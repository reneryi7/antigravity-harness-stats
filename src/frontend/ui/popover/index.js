'use strict';

const controller = require('./controller');
const virtualSteps = require('./virtual-steps');
const cards = require('./cards');
const liveUpdater = require('./live-updater');

module.exports = {
  ...controller,
  ...virtualSteps,
  ...cards,
  ...liveUpdater
};
