'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('shuoxie', {
  getState: () => ipcRenderer.invoke('app:getState'),
  setConfig: (patch) => ipcRenderer.invoke('config:set', patch),
  setApiKey: (key) => ipcRenderer.invoke('config:setApiKey', key),
  setDoubaoKey: (key) => ipcRenderer.invoke('config:setDoubaoKey', key),
  testDoubao: () => ipcRenderer.invoke('doubao:test'),
  openDoubaoConsole: () => ipcRenderer.invoke('doubao:openConsole'),
  setArkKey: (key) => ipcRenderer.invoke('config:setArkKey', key),
  testArk: () => ipcRenderer.invoke('ark:test'),
  openArkConsole: () => ipcRenderer.invoke('ark:openConsole'),
  testConnection: () => ipcRenderer.invoke('api:test'),
  polishPreview: (text) => ipcRenderer.invoke('api:polishPreview', text),
  requestMic: () => ipcRenderer.invoke('perm:requestMic'),
  requestAccessibility: () => ipcRenderer.invoke('perm:requestAccessibility'),
  historyList: () => ipcRenderer.invoke('history:list'),
  historyRemove: (id) => ipcRenderer.invoke('history:remove', id),
  historyClear: () => ipcRenderer.invoke('history:clear'),
  copy: (text) => ipcRenderer.invoke('clipboard:write', text),
  onState: (cb) => ipcRenderer.on('app:state', (_e, payload) => cb(payload)),
  onHistoryChanged: (cb) => ipcRenderer.on('history:changed', () => cb()),
  onNavigate: (cb) => ipcRenderer.on('nav:goto', (_e, page) => cb(page)),
});
