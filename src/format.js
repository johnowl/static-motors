// Version of the data format: the manifest and the index files the browser
// reads. Bump it whenever their layout changes. app.js is built with the value
// it understands and reloads the page when the manifest says otherwise, so an
// old app never reads new data (proofs/tla/Deploy.tla: FormatCheck).
export const FORMAT = 1;
