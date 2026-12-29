'use strict';

const HANDLERS = Object.assign(
  {},
  require('./control'),
  require('./input'),
  require('./vision'),
  require('./data'),
  require('./ai'),
  require('./window'),
  require('./device'),
  require('./system'),
  require('./code'),
);

module.exports = { HANDLERS };
