const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = file => fs.readFileSync(path.join(__dirname, '../addon', file), 'utf8');

function fixture() {
  const items = new Map();
  let bookmarks = '{}';
  for (const id of [1, 2]) {
    items.set(id, { id, libraryID: 1, isRegularItem: () => true, getField: () => 'Paper ' + id });
    items.set(id + 10, {
      id: id + 10, key: 'PDF' + id, libraryID: 1, parentItemID: id,
      getField: () => id + '.pdf', isRegularItem: () => false, isPDFAttachment: () => true,
    });
  }
  const c = vm.createContext({
    Zotero: {
      Items: { get: id => items.get(id) }, Libraries: { get: () => ({ editable: true }) },
      Reader: { getByTabID: id => id === 'reader' ? { itemID: 11 } : null },
    },
    Services: { prefs: {
      getStringPref: () => bookmarks,
      setStringPref: (_, value) => { bookmarks = value; },
    } },
  });
  vm.runInContext(['providers.js', 'bootstrap.js'].map(source).join('\n'), c);
  for (const id of [11, 12]) {
    c.savePDFBookmarks(c.snapshotPDFs([items.get(id)]), 'https://chatgpt.com/c/test-' + id);
  }
  return { c, items };
}

test('Zotero 11 uses the active library tab for PDFs, bookmarks and exports regardless of tab ID', async () => {
  const { c, items } = fixture();
  const tabs = { selectedIsLibrary: true, selectedType: 'library' };
  const window = { Zotero_Tabs: tabs, ZoteroPane: {
    get libraryView() { return { tabID: tabs.selectedID, loaded: true }; },
    getSelectedItems: () => [items.get(tabs.selectedID === 'tab-second' ? 12 : 11)],
  } };
  for (const [id, parent] of [['zotero-pane', 1], ['tab-second', 2], ['zotero-pane', 1]]) {
    tabs.selectedID = id;
    assert.equal((await c.selectPDFAttachments(window))[0], items.get(parent + 10));
    assert.equal(c.currentPDFBookmarks(window)[0].identity, '1:PDF' + parent);
    assert.equal(c.currentExportParent(window).id, parent);
  }
});

test('unloaded, missing and switching library views never reuse a previous selection', async () => {
  const { c, items } = fixture();
  for (const [selectedType, libraryView] of [
    ['library-unloaded', { tabID: 'new' }], ['library', null],
    ['library', { tabID: 'previous' }], ['library', { tabID: 'new', loaded: false }],
  ]) {
    const window = {
      Zotero_Tabs: { selectedID: 'new', selectedIsLibrary: true, selectedType },
      ZoteroPane: { libraryView, getSelectedItems: () => assert.fail('stale view') },
    };
    await assert.rejects(c.selectPDFAttachments(window), /请先/);
    assert.equal(c.currentPDFBookmarks(window).length, 0);
    assert.throws(() => c.currentExportParent(window), /一篇文献/);
    assert.equal((await c.selectPDFAttachments(window, 'upload', [items.get(12)]))[0].id, 12);
  }
});

test('reader-only windows work without a library view and note tabs cannot borrow a PDF', async () => {
  const { c, items } = fixture();
  const window = { Zotero_Tabs: { selectedID: 'reader', selectedIsLibrary: false },
    ZoteroPane: { libraryView: null, getSelectedItems: () => assert.fail('not a library') } };
  assert.equal((await c.selectPDFAttachments(window))[0], items.get(11));
  assert.equal(c.currentPDFBookmarks(window)[0].identity, '1:PDF1');
  assert.equal(c.currentExportParent(window).id, 1);
  window.Zotero_Tabs.selectedID = 'note';
  await assert.rejects(c.selectPDFAttachments(window), /不是 PDF/);
  assert.equal(c.currentPDFBookmarks(window).length, 0);
  assert.throws(() => c.currentExportParent(window), /一篇文献/);
});

test('Zotero 11 loads packaged scripts with explicit permission and isolates rich export globals', async () => {
  const rootURI = 'jar:file:///sidebar.xpi!/';
  const loaded = [];
  const c = vm.createContext({
    Zotero: { getMainWindows: () => [] },
    Services: { scriptloader: { loadSubScriptWithOptions(url, { target, allowUnsafeURL }) {
      assert.equal(allowUnsafeURL, true);
      assert.ok(url.startsWith(rootURI));
      const file = url.slice(rootURI.length);
      loaded.push(file);
      const scope = target === bootstrapGlobal ? c : target;
      if (!vm.isContext(scope)) vm.createContext(scope);
      vm.runInContext(source(file), scope);
    } } },
  });
  vm.runInContext(source('bootstrap.js'), c);
  const bootstrapGlobal = vm.runInContext('globalThis', c);
  c.registerSidebarLinks = () => {};
  await c.startup({ rootURI, version: JSON.parse(source('manifest.json')).version });
  assert.equal(c.sidebarText('ChatGPT'), 'ChatGPT');
  c.renderConversationRichText({ title: 'Paper' }, {
    url: 'https://chatgpt.com/c/example', messages: [{ role: 'user', markdown: 'hello' }],
  }, 'Example', 'note');
  assert.equal(c.markdownit, undefined);
  assert.deepEqual(loaded, ['ui.js', 'providers.js', 'settings.js',
    'vendor/markdown-it.min.js', 'vendor/katex.min.js', 'export-formats.js']);
});
