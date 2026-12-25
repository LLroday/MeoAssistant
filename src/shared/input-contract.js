'use strict';

const inputModes = Object.freeze(['', 'foreground', 'background_msg', 'cdp']);
const deviceBackends = Object.freeze(['auto', 'win32', 'bitblt', 'wgc', 'wgc_hdr', 'mock', 'adb', 'browser', 'child_session']);

module.exports = { inputModes, deviceBackends };
