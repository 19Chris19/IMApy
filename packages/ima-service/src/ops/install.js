'use strict';

// Prepares one state directory. It can be interrupted anywhere and simply run again: a note
// written first and removed last tells an unfinished installation of ours from anybody else's files.
const fs = require('node:fs');
const path = require('node:path');
const { fail, stat, read } = require('./state-files');
const { readConfigFile, applyConfig, writeDurably, syncDirectory, editConfig } = require('./service-config');
const { buildProviderAEnv } = require('../provider-a-release');
const { authorizeNewInstall, markerPath, setupMarkerPath } = require('../startup-state-guard');

const CONFIG = 'service.env', NOTE = '.imapy-service-installing', LIBRARY = 'IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID';
// The digits in the address of the knowledge base page.
const LIBRARY_ID = /^[1-9][0-9]{0,29}$/u;
const TEMPORARY = '\\.[a-f0-9-]{36}\\.tmp$';
const NOTE_PART = new RegExp(`^\\${NOTE}${TEMPORARY}`, 'u'), PART = new RegExp(`^(?:service\\.env|ima-web-agent-accounts\\.json\\.setup-required)${TEMPORARY}`, 'u');
// Includes the report path emitted for rollback to earlier releases.
const STATE_PATHS = ['IMA_WEB_AGENT_ACCOUNT_STORE_PATH', 'IMA_WEB_AGENT_ACCOUNT_STORE_KEY_PATH', 'IMA_QA_CONVERSATION_STORE_PATH', 'IMA_QA_EXERCISE_REPORT_STORE_PATH'];
const protectedDirectory = () => fail('existing_installation_protected', '目录里已有内容，不能当作新安装');

function configText(directory, { port, library, modern }) {
  let text;
  if (library && !LIBRARY_ID.test(library)) throw fail('arguments_invalid', '知识库 ID 应是知识库网址里的那串数字');
  try { text = buildProviderAEnv({ stateDirectory: directory, sharedKnowledgeBaseId: library || 'not-set', listenAddress: '127.0.0.1', ...(port ? { port } : {}) }); }
  catch { throw fail('arguments_invalid', '端口不正确'); }
  const configured = library ? text : text.replace(new RegExp(`^(${LIBRARY}=).*$`, 'mu'), '$1');
  if (!modern) return configured;
  const defaults = { IMA_IMAPY_ENABLED: '1', IMA_WEB_AGENT_WEB_MODE: 'knowledge_agent',
    IMA_IMAPY_DEVICE_CONTEXT_PATH: path.join(directory, 'ima-device-contexts.json') };
  return editConfig(configured, Object.entries(defaults).map(([name, to]) => ({ name, to })));
}
// Only what the caller states is compared: a setting completed by hand later is not a conflict.
const sameSettings = (values, wanted, { port, library }) => (!port || Number(values.PORT) === Number(wanted.PORT))
  && (!library || read(values, LIBRARY) === wanted[LIBRARY]);

function install({ directory, port, library, modern }) {
  const config = path.join(directory, CONFIG), note = path.join(directory, NOTE);
  const text = configText(directory, { port, library, modern }), wanted = require('dotenv').parse(text);
  const found = stat(directory);
  if (found && !found.isDirectory()) throw protectedDirectory();
  const names = found ? fs.readdirSync(directory) : [], noted = names.includes(NOTE);
  const store = wanted.IMA_WEB_AGENT_ACCOUNT_STORE_PATH, permit = markerPath(store), setup = setupMarkerPath(store);
  const values = names.includes(CONFIG) && stat(config).isFile() ? readConfigFile(config) : null;
  const ours = values?.IMA_QA_PROVIDER === 'ima-web-agent' && STATE_PATHS.every(name => read(values, name) && path.resolve(values[name]) === path.resolve(wanted[name]));
  const result = (settings, extra) => ({ state: 'initialized', config, ...extra, ...(read(settings, LIBRARY) ? {} : { needs: [LIBRARY] }) });

  // Complete: prepared and not started yet, or in use. Neither the configuration nor any data is written.
  if (ours && (stat(store) || stat(permit))) {
    if (!sameSettings(values, wanted, { port, library })) throw fail('install_settings_conflict', '已经装好，端口或知识库与这次给的不同；没有改动');
    if (noted) { fs.rmSync(note); syncDirectory(directory); }
    return result(values, { alreadyInstalled: true });
  }
  // Without the note, a configuration that has lost its account store is a damaged installation, not an unfinished one.
  const known = name => NOTE_PART.test(name) || (noted && (name === NOTE || name === CONFIG || name === path.basename(permit) || name === path.basename(setup) || PART.test(name)));
  if (!names.every(name => known(name) && stat(path.join(directory, name)).isFile())) throw protectedDirectory();

  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(directory, 0o700);
  if (!noted) writeDurably(note, '{"schemaVersion":1}\n');
  const keep = ours && sameSettings(values, wanted, { port, library });
  if (!keep) writeDurably(config, text);
  applyConfig(readConfigFile(config));
  // Before the permission to start, so an installation without an ID never looks complete without this marker.
  if (read(process.env, LIBRARY)) fs.rmSync(setup, { force: true });
  else writeDurably(setup, '{"schemaVersion":1}\n');
  authorizeNewInstall(process.env);
  for (const name of names) if (NOTE_PART.test(name) || PART.test(name)) fs.rmSync(path.join(directory, name));
  syncDirectory(directory);
  fs.rmSync(note);
  syncDirectory(directory);
  return result(process.env);
}

module.exports = { install, LIBRARY_ID };
