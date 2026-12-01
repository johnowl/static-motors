---------------------------- MODULE Publish ----------------------------
(***************************************************************************)
(* The publish protocol of the static site, and one visitor loading it.    *)
(*                                                                         *)
(* The publisher produces versions 1, 2, ... of the site. An update job    *)
(* publishes a new delta segment and new tombstones; a merge also builds a *)
(* new base index ("generation"): core bitmaps, cards and so on.          *)
(*                                                                         *)
(* A visitor reads manifest.json, then the files it points to, one request *)
(* at a time - and the publisher may run between any two requests.        *)
(*                                                                         *)
(* VersionedFiles = FALSE is the original code: the delta is versioned by  *)
(* file name, but tombstones (index/deleted.bin) and the base index        *)
(* (index/core.bin, cards/...) are overwritten in place.                   *)
(* VersionedFiles = TRUE: every file a manifest points to is immutable,    *)
(* and the last Keep versions / generations are kept on disk.              *)
(* Retry = TRUE: on a missing file the visitor starts over from the        *)
(* manifest.                                                               *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS MaxVersion, Keep, VersionedFiles, Retry

VARIABLES
  latest,    \* version the manifest points to
  gen,       \* base generation of the latest version
  genOf,     \* version -> generation it was built on
  tombFile,  \* unversioned files: the version whose tombstones index/deleted.bin holds
  coreFile,  \*                    the generation whose index index/core.bin holds
  pc,        \* visitor: "start" | "manifest" | "delta" | "tomb" | "ready" | "missing"
  mv,        \* version of the manifest the visitor read
  gotDelta, gotTomb, gotCore

vars == <<latest, gen, genOf, tombFile, coreFile, pc, mv, gotDelta, gotTomb, gotCore>>
site == <<latest, gen, genOf, tombFile, coreFile>>
visitor == <<pc, mv, gotDelta, gotTomb, gotCore>>

Versions == 1..MaxVersion

\* Files still on disk (versioned files are pruned to the last Keep).
KeptVersion(v) == v > latest - Keep
KeptGen(g) == g > gen - Keep

Init ==
  /\ latest = 1 /\ gen = 1 /\ genOf = [v \in Versions |-> 1]
  /\ tombFile = 1 /\ coreFile = 1
  /\ pc = "start" /\ mv = 0 /\ gotDelta = 0 /\ gotTomb = 0 /\ gotCore = 0

\* ---------------------------------------------------------------- publisher

Update ==
  /\ latest < MaxVersion
  /\ latest' = latest + 1
  /\ genOf' = [genOf EXCEPT ![latest + 1] = gen]
  /\ tombFile' = latest + 1
  /\ UNCHANGED <<gen, coreFile>>
  /\ UNCHANGED visitor

Merge ==
  /\ latest < MaxVersion
  /\ latest' = latest + 1
  /\ gen' = gen + 1
  /\ genOf' = [genOf EXCEPT ![latest + 1] = gen + 1]
  /\ tombFile' = latest + 1
  /\ coreFile' = gen + 1
  /\ UNCHANGED visitor

\* ------------------------------------------------------------------ visitor

ReadManifest ==
  /\ pc = "start"
  /\ pc' = "manifest" /\ mv' = latest
  /\ UNCHANGED <<gotDelta, gotTomb, gotCore>> /\ UNCHANGED site

ReadDelta ==   \* the delta was always versioned by file name
  /\ pc = "manifest"
  /\ IF KeptVersion(mv)
       THEN pc' = "delta" /\ gotDelta' = mv
       ELSE pc' = "missing" /\ UNCHANGED gotDelta
  /\ UNCHANGED <<mv, gotTomb, gotCore>> /\ UNCHANGED site

ReadTombstones ==
  /\ pc = "delta"
  /\ IF ~VersionedFiles
       THEN pc' = "tomb" /\ gotTomb' = tombFile
       ELSE IF KeptVersion(mv)
         THEN pc' = "tomb" /\ gotTomb' = mv
         ELSE pc' = "missing" /\ UNCHANGED gotTomb
  /\ UNCHANGED <<mv, gotDelta, gotCore>> /\ UNCHANGED site

ReadCore ==
  /\ pc = "tomb"
  /\ IF ~VersionedFiles
       THEN pc' = "ready" /\ gotCore' = coreFile
       ELSE IF KeptGen(genOf[mv])
         THEN pc' = "ready" /\ gotCore' = genOf[mv]
         ELSE pc' = "missing" /\ UNCHANGED gotCore
  /\ UNCHANGED <<mv, gotDelta, gotTomb>> /\ UNCHANGED site

StartOver ==
  /\ Retry /\ pc = "missing"
  /\ pc' = "start" /\ mv' = 0 /\ gotDelta' = 0 /\ gotTomb' = 0 /\ gotCore' = 0
  /\ UNCHANGED site

VisitorStep == ReadManifest \/ ReadDelta \/ ReadTombstones \/ ReadCore \/ StartOver

Next == Update \/ Merge \/ VisitorStep \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars /\ WF_vars(VisitorStep)

\* ---------------------------------------------------------------- properties

\* Safety: a visitor that finished loading uses one version of everything.
Consistent ==
  pc = "ready" => (gotDelta = mv /\ gotTomb = mv /\ gotCore = genOf[mv])

\* Liveness: every visitor ends up with a consistent site.
EventuallyReady == <>(pc = "ready")

=============================================================================
