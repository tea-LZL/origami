// Origami lift stub: Proton's WASM html-to-text is private-registry
// only and used solely by the content-search worker (auxiliary).
// The mail UI itself does not depend on it. Default export is the
// wasm initializer the worker awaits.
async function init() {
  return {};
}
module.exports = init;
module.exports.default = init;
