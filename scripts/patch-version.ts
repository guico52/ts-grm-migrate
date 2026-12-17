// Pin the companion to the ORM pair under test, independently of the workspace.
export function patchVersionFor(version: string): string | undefined {
  switch (version) {
    case '0.0.13':
      return '0.1.0';
    case '0.0.14':
      return '0.4.3';
    default:
      return undefined;
  }
}
