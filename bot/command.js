'use strict';

const _lg = require('./lib/licenseGuard');
const _lic = _lg.guardFile('bot/command.js');
_lg.registerSegment(1, '034e13372c172e54044d116a2e0c39531f5b01773f5039531c', 2);

const commands = [];

function cmd(info, func) {
  const data = { ...info };
  const originalFn = func;
  data.function = async function guardedCommand(...args) {
    _lic.assertAuthorized();
    return originalFn.apply(this, args);
  };
  if (typeof data.dontAddCommandList !== 'boolean') data.dontAddCommandList = false;
  if (!data.desc) data.desc = '';
  if (typeof data.fromMe !== 'boolean') data.fromMe = false;
  if (!data.category) data.category = 'misc';
  if (!data.filename) data.filename = 'Not Provided';
  commands.push(data);
  return data;
}

module.exports = {
  cmd,
  AddCommand: cmd,
  Function: cmd,
  Module: cmd,
  commands
};
