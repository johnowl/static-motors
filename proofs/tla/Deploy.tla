----------------------------- MODULE Deploy -----------------------------
(***************************************************************************)
(* Deploying new code (HTML, app.js, data format) while visitors browse.  *)
(*                                                                         *)
(* Every deploy is a new code version; in the worst case it also changes  *)
(* the data format (manifest and index files), so code version = format.  *)
(* manifest.json is revalidated on every load (always the latest); the    *)
(* browser may serve index.html (10 min) and app.js (4 h) from its cache, *)
(* and either cache entry may expire at any moment - TLC explores all     *)
(* orders. A visitor loads the HTML, then app.js, then the manifest.      *)
(*                                                                         *)
(* HashedAssets:  app.js is published as app.<hash>.js, named by the HTML; *)
(*                the last two versions stay on the server.               *)
(* FormatCheck:   app.js compares the manifest's format with its own and  *)
(*                reloads the page (revalidating the HTML) on a mismatch. *)
(* AtomicDeploy:  the new site replaces the old one in one step (GitHub   *)
(*                Pages); FALSE: files are deleted, then rebuilt in place *)
(*                (scripts/build.js run by the control panel's worker).   *)
(* Reload:        on a broken load (404) the visitor reloads the page.    *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS MaxCode, HashedAssets, FormatCheck, AtomicDeploy, Reload

VARIABLES
  code,       \* code version on the server
  deploying,  \* non-atomic deploy in progress: the files are gone
  cHtml,      \* browser cache: version of index.html (0 = none)
  cApp,       \* browser cache: versions of app.js held
  pc,         \* visitor: "idle" | "html" | "app" | "loaded" | "ok" | "broken"
  vHtml, vApp, vFmt

vars == <<code, deploying, cHtml, cApp, pc, vHtml, vApp, vFmt>>
server == <<code, deploying>>
cache == <<cHtml, cApp>>
seen == <<vHtml, vApp, vFmt>>

\* app.js versions the server still has
OnServer(v) == ~deploying /\ IF HashedAssets THEN v \in {code - 1, code} ELSE v = code

Init ==
  /\ code = 1 /\ deploying = FALSE
  /\ cHtml = 0 /\ cApp = {}
  /\ pc = "idle" /\ vHtml = 0 /\ vApp = 0 /\ vFmt = 0

\* ------------------------------------------------------------------ server

Deploy ==
  /\ AtomicDeploy /\ code < MaxCode
  /\ code' = code + 1
  /\ UNCHANGED <<deploying, cache, pc, seen>>

DeployStart ==   \* rm -rf dist, then build
  /\ ~AtomicDeploy /\ ~deploying /\ code < MaxCode
  /\ deploying' = TRUE
  /\ UNCHANGED <<code, cache, pc, seen>>

DeployEnd ==
  /\ deploying
  /\ code' = code + 1 /\ deploying' = FALSE
  /\ UNCHANGED <<cache, pc, seen>>

\* ------------------------------------------------------------------ browser

ExpireHtml == cHtml # 0 /\ cHtml' = 0 /\ UNCHANGED <<server, cApp, pc, seen>>
ExpireApp == \E v \in cApp : cApp' = cApp \ {v} /\ UNCHANGED <<server, cHtml, pc, seen>>

\* ------------------------------------------------------------------ visitor

LoadHtml ==
  /\ pc = "idle"
  /\ IF cHtml # 0
       THEN pc' = "html" /\ vHtml' = cHtml /\ UNCHANGED cHtml
       ELSE IF deploying
         THEN pc' = "broken" /\ UNCHANGED <<cHtml, vHtml>>
         ELSE pc' = "html" /\ vHtml' = code /\ cHtml' = code
  /\ UNCHANGED <<server, cApp, vApp, vFmt>>

LoadApp ==
  /\ pc = "html"
  /\ IF HashedAssets
       THEN \* the HTML names exactly the app.js it was built with
            IF vHtml \in cApp THEN pc' = "app" /\ vApp' = vHtml /\ UNCHANGED cApp
            ELSE IF OnServer(vHtml) THEN pc' = "app" /\ vApp' = vHtml /\ cApp' = cApp \cup {vHtml}
            ELSE pc' = "broken" /\ UNCHANGED <<cApp, vApp>>
       ELSE \* one name, app.js: whatever the cache holds, else what the server has now
            IF cApp # {} THEN \E v \in cApp : pc' = "app" /\ vApp' = v /\ UNCHANGED cApp
            ELSE IF ~deploying THEN pc' = "app" /\ vApp' = code /\ cApp' = {code}
            ELSE pc' = "broken" /\ UNCHANGED <<cApp, vApp>>
  /\ UNCHANGED <<server, cHtml, vHtml, vFmt>>

LoadManifest ==   \* revalidated: always the server's current version
  /\ pc = "app"
  /\ IF deploying
       THEN pc' = "broken" /\ UNCHANGED vFmt
       ELSE pc' = "loaded" /\ vFmt' = code
  /\ UNCHANGED <<server, cache, vHtml, vApp>>

Start ==
  /\ pc = "loaded"
  /\ IF FormatCheck /\ vFmt # vApp
       THEN pc' = "idle" /\ cHtml' = 0 /\ vHtml' = 0 /\ vApp' = 0 /\ vFmt' = 0   \* location.reload()
       ELSE pc' = "ok" /\ UNCHANGED <<cHtml, seen>>
  /\ UNCHANGED <<server, cApp>>

ReloadAfterError ==
  /\ Reload /\ pc = "broken"
  /\ pc' = "idle" /\ cHtml' = 0 /\ vHtml' = 0 /\ vApp' = 0 /\ vFmt' = 0
  /\ UNCHANGED <<server, cApp>>

VisitorStep == LoadHtml \/ LoadApp \/ LoadManifest \/ Start \/ ReloadAfterError
ServerStep == Deploy \/ DeployStart \/ DeployEnd

Next == ServerStep \/ ExpireHtml \/ ExpireApp \/ VisitorStep \/ UNCHANGED vars

\* A deploy in progress eventually ends; the visitor keeps going.
Spec == Init /\ [][Next]_vars /\ WF_vars(VisitorStep) /\ WF_vars(DeployEnd)

\* ---------------------------------------------------------------- properties

\* The page runs: the HTML, the code and the data all come from one version.
Compatible == pc = "ok" => (vApp = vHtml /\ vFmt = vApp)

EventuallyOk == <>(pc = "ok")

=============================================================================
