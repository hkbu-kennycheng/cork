'use strict';
// Cork stub for Node's lib/internal/source_map/source_map_cache.js.
//
// Node's real implementation requires `internalBinding('source_map')` and
// `internalBinding('errors').setSourceMapsEnabled` (V8 inspector-based source
// map machinery Cork does not have). The assert stack only consumes
// getSourceMapsSupport / findSourceMap / getSourceLine; with no source-map
// support these are inert: support disabled, no source maps, no source lines.

const kDisabled = Object.freeze({
  __proto__: null,
  enabled: false,
  nodeModules: false,
  generatedCode: false,
});

function getSourceMapsSupport() {
  return kDisabled;
}

function setSourceMapsSupport(enabled, options = undefined) {
  // Cork has no source-map support; nothing to enable.
}

function findSourceMap(filename) {
  return undefined;
}

function getSourceLine(filename, line, column) {
  return undefined;
}

module.exports = {
  getSourceMapsSupport,
  setSourceMapsSupport,
  findSourceMap,
  getSourceLine,
};
