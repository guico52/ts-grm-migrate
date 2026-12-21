const assert = require('node:assert/strict');
const vscode = require('vscode');
exports.run = async () => {
  const ext = vscode.extensions.getExtension('ts-grm-migrate.ts-grm-migrate-review');
  assert.ok(ext);
  await ext.activate();
  const list = await vscode.commands.getCommands();
  for (const command of ['tgm.preview', 'tgm.review', 'tgm.navigate'])
    assert.ok(list.includes(command));
  const uri = vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, 'sample.sql');
  await vscode.commands.executeCommand('tgm.navigate', uri, 1);
  assert.equal(vscode.window.activeTextEditor.document.uri.fsPath, uri.fsPath);
  assert.equal(vscode.window.activeTextEditor.selection.active.line, 1);
  await assert.rejects(vscode.commands.executeCommand('tgm.navigate', uri, 200));
  await vscode.commands.executeCommand('tgm.preview', uri);
  assert.ok(
    vscode.window.tabGroups.all.some((group) =>
      group.tabs.some((tab) => tab.input instanceof vscode.TabInputTextDiff),
    ),
  );
  await vscode.workspace.fs.writeFile(
    vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, 'passed'),
    Buffer.from('ok'),
  );
};
