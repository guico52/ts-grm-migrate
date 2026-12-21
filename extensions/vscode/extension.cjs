// @see https://code.visualstudio.com/api/references/vscode-api
function findings(report) {
  const entries = [];
  for (const run of report.runs) {
    if (run.tool?.driver?.name !== 'ts-grm-migrate') continue;
    for (const result of run.results ?? []) {
      const location = result.locations?.[0]?.physicalLocation;
      const line = location?.region?.startLine;
      const raw = location?.artifactLocation?.uri;
      if (typeof raw !== 'string' || !Number.isSafeInteger(line) || line < 1) continue;
      let parts;
      try {
        parts = raw.split('/').map(decodeURIComponent);
      } catch {
        continue;
      }
      if (
        parts.some((p) => !p || p === '.' || p === '..' || /[\\/:\0]/.test(p)) ||
        !parts.at(-1).endsWith('.sql')
      )
        continue;
      entries.push({
        parts,
        line: line - 1,
        message: String(result.message?.text ?? result.ruleId),
        rule: result.ruleId,
        level: result.level,
      });
    }
  }
  return entries;
}

function activate(context, v = require('vscode')) {
  const { workspace, window, commands, Uri } = v;
  const collection = v.languages.createDiagnosticCollection('tgm');
  context.subscriptions.push(collection);
  const register = (id, action) =>
    context.subscriptions.push(commands.registerCommand(`tgm.${id}`, action));
  const pick = async (ext) =>
    (await window.showOpenDialog({ canSelectMany: false, filters: { [ext]: [ext] } }))?.[0];
  register('review', async () => {
    const file = await pick('sarif');
    if (!file) return;
    const root = workspace.getWorkspaceFolder(file)?.uri;
    if (!root) throw Error('Select a report inside the project.');
    const results = findings(
      JSON.parse(new TextDecoder().decode(await workspace.fs.readFile(file))),
    );
    collection.clear();
    for (const r of results) {
      const uri = Uri.joinPath(root, ...r.parts);
      const item = new v.Diagnostic(
        new v.Range(r.line, 0, r.line, 1),
        r.message,
        r.level === 'error' ? v.DiagnosticSeverity.Error : v.DiagnosticSeverity.Warning,
      );
      item.code = r.rule;
      item.source = 'tgm';
      collection.set(uri, [...(collection.get(uri) ?? []), item]);
    }
  });
  let pending;
  register('navigate', async (uri, line) => {
    if (!uri) {
      const choices = Array.from(collection).flatMap(([resource, items]) =>
        items.map((item) => ({
          label: item.message,
          description: workspace.asRelativePath(resource),
          uri: resource,
          line: item.range.start.line,
        })),
      );
      const pick = await window.showQuickPick(choices);
      if (!pick) return;
      ({ uri, line } = pick);
    }
    if (
      !uri.path.endsWith('.sql') ||
      !workspace.getWorkspaceFolder(uri) ||
      !Number.isSafeInteger(line) ||
      line < 0
    )
      throw Error('Invalid workspace migration location.');
    const doc = await workspace.openTextDocument(uri);
    if (line >= doc.lineCount) throw Error('Refresh migration findings.');
    await window.showTextDocument(doc, { selection: new v.Range(line, 0, line, 0) });
  });
  register('preview', async (candidate) => {
    pending = undefined;
    const target = window.activeTextEditor?.document;
    if (!target || !target.uri.path.endsWith('.sql') || !workspace.getWorkspaceFolder(target.uri))
      throw Error('Open a workspace SQL migration first.');
    const file = candidate ?? (await pick('sql'));
    if (candidate && (!candidate.path.endsWith('.sql') || !workspace.getWorkspaceFolder(candidate)))
      throw Error('Invalid workspace migration.');
    if (!file) return;
    const source = await workspace.openTextDocument(file);
    const proposal = { target, source, version: target.version, revision: source.version };
    await commands.executeCommand('vscode.diff', target.uri, file, 'TGM · Proposed migration');
    pending = proposal;
  });
  register('apply', async () => {
    const p = pending;
    if (!p || !workspace.isTrusted) return;
    const { target, source } = p;
    if (
      (await window.showWarningMessage(
        `Replace ${target.uri.path} with ${source.uri.path} in the editor?`,
        { modal: true },
        'Replace',
      )) !== 'Replace'
    )
      return;
    if (
      pending !== p ||
      target.isClosed ||
      source.isClosed ||
      target.version !== p.version ||
      source.version !== p.revision ||
      !workspace.isTrusted
    )
      throw Error('Preview again before applying changes.');
    pending = undefined;
    const edit = new v.WorkspaceEdit();
    edit.replace(
      target.uri,
      new v.Range(target.positionAt(0), target.positionAt(target.getText().length)),
      source.getText(),
    );
    if (!(await workspace.applyEdit(edit))) throw Error('Edit rejected.');
  });
}
module.exports = { activate, findings };
