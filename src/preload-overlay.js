'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('shuoxie', {
  onRecStart: (cb) => ipcRenderer.on('rec:start', (_e, payload) => cb(payload)),
  onRecStop: (cb) => ipcRenderer.on('rec:stop', (_e, payload) => cb(payload)),
  onRecCancel: (cb) => ipcRenderer.on('rec:cancel', (_e, payload) => cb(payload)),
  onState: (cb) => ipcRenderer.on('overlay:state', (_e, payload) => cb(payload)),
  recData: (payload) => ipcRenderer.send('rec:data', payload),
  // 边说边识别
  onStreamAuth: (cb) => ipcRenderer.on('rec:streamAuth', (_e, payload) => cb(payload)),
  streamResult: (payload) => ipcRenderer.send('rec:streamResult', payload),
  // 把一段现成的录音识别一遍
  onTranscribe: (cb) => ipcRenderer.on('stt:transcribe', (_e, payload) => cb(payload)),
  transcribeResult: (payload) => ipcRenderer.send('stt:transcribeResult', payload),
  // 测速工具用
  onBenchRealtime: (cb) => ipcRenderer.on('bench:realtime', (_e, payload) => cb(payload)),
  benchRealtimeResult: (payload) => ipcRenderer.send('bench:realtimeResult', payload),
  recError: (payload) => ipcRenderer.send('rec:error', payload),
});
