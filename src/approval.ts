import { createPublicKey, verify } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { diagnostic } from './diagnostics/error.js';

export interface SignedApproval {
  readonly project: string;
  readonly environment: string;
  readonly target: string;
  readonly actor: string;
  readonly policyVersion: string;
  /** Trusted PEM, provisioned independently of the plan and signature. */
  readonly publicKey: string;
  readonly planFile: string;
  readonly approvalFile: string;
}

export function approvalPayload(
  scope: Pick<SignedApproval, 'project' | 'environment' | 'target' | 'actor' | 'policyVersion'>,
  digest: string,
  expiresAt: number,
) {
  const fields = [scope.project, scope.environment, scope.target, scope.actor, scope.policyVersion];
  if (
    fields.some((v) => typeof v !== 'string' || !v.trim()) ||
    typeof digest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(digest) ||
    !Number.isSafeInteger(expiresAt)
  )
    throw diagnostic('approval_invalid');
  return JSON.stringify(['ts-grm-migrate/approval/v1', 'deploy', ...fields, digest, expiresAt]);
}

export async function verifyApproval(scope: SignedApproval, cwd: string) {
  try {
    const key = createPublicKey(scope.publicKey);
    const { digest, expiresAt, signature } = JSON.parse(
      await readFile(path.resolve(cwd, scope.approvalFile), 'utf8'),
    );
    const payload = approvalPayload(scope, digest, expiresAt);
    if (
      key.asymmetricKeyType !== 'ed25519' ||
      typeof signature !== 'string' ||
      expiresAt <= Date.now() ||
      !verify(null, Buffer.from(payload), key, Buffer.from(signature, 'base64'))
    )
      throw diagnostic('approval_invalid');
    return { digest: String(digest), expiresAt: Number(expiresAt) };
  } catch {
    throw diagnostic('approval_invalid');
  }
}
