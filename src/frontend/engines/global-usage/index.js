'use strict';

const cacheStore = require('./cache-store');
const indexer = require('./indexer');
const aggregator = require('./aggregator');

module.exports = {
  ...cacheStore,
  ...indexer,
  ...aggregator
};
