import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PUBLIC_DIR = fileURLToPath(new URL('../../public', import.meta.url));

export const APP_JS_MODULES = Object.freeze([
  'app.js',
  'app-tasks.js',
  'services-hub.js',
  'timeline.js',
  'workspace-docks.js',
  'workspace-events.js',
  'workspace-actions.js',
  'model-picker.js',
  'visualizer.js',
  'autopilot-ui.js',
]);

export const CONCLAVE_JS_MODULES = Object.freeze([
  'conclave-stage.js',
  'conclave.js',
]);

export const WORKSPACE_CSS_MODULES = Object.freeze([
  'workspace.css',
  'panels-settings.css',
  'conclave-docks.css',
  'browser-docks.css',
  'polish-spine.css',
  'responsive-polish.css',
  'features.css',
]);

export const SETTINGS_JS_MODULES = Object.freeze([
  'settings.js',
  'settings-studio.js',
]);

export async function readConclaveBundleJs() {
  const parts = await Promise.all(
    CONCLAVE_JS_MODULES.map(f => fs.readFile(path.join(PUBLIC_DIR, f), 'utf8'))
  );
  return parts.join('\n').replace(/\r\n/g, '\n');
}

export async function readSettingsBundleJs() {
  const parts = await Promise.all(
    SETTINGS_JS_MODULES.map(f => fs.readFile(path.join(PUBLIC_DIR, f), 'utf8'))
  );
  return parts.join('\n').replace(/\r\n/g, '\n');
}

export async function readAppBundleJs() {
  const parts = await Promise.all(
    APP_JS_MODULES.map(f => fs.readFile(path.join(PUBLIC_DIR, f), 'utf8'))
  );
  return parts.join('\n').replace(/\r\n/g, '\n');
}

export async function readWorkspaceBundleCss() {
  const parts = await Promise.all(
    WORKSPACE_CSS_MODULES.map(f => fs.readFile(path.join(PUBLIC_DIR, f), 'utf8'))
  );
  return parts.join('\n').replace(/\r\n/g, '\n');
}
