import { buildNative } from './lib/build-native.mjs';

buildNative('childsession', 'meo-childsession-host.exe', ['System.ServiceProcess', 'System.Management'], true);
