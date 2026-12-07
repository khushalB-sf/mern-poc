/**
 * T-46 (4): what .github/workflows/deploy.yml promises. Read as text, like ci.yml's checks in deploy.images.test.ts. What GitHub does with
 * it (the approval prompt, the environment's secrets, SSH to a host) cannot be run from here; these pin the rules that a later edit
 * could quietly break.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(__dirname, '../../..');
const deploy = readFileSync(resolve(root, '.github/workflows/deploy.yml'), 'utf8');
const lines = deploy.split('\n');

/** The text of every `run: |` block. */
function runBlocks(): string[] {
  const blocks: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(?:- )?run: \|$/.exec(lines[i]!);
    if (!m) continue;
    const indent = m[1]!.length + (lines[i]!.includes('- run') ? 2 : 0);
    const body: string[] = [];
    for (
      let j = i + 1;
      j < lines.length && (lines[j]!.trim() === '' || /^\s*/.exec(lines[j]!)![0].length > indent);
      j++
    ) {
      body.push(lines[j]!);
    }
    blocks.push(body.join('\n'));
  }
  return blocks;
}
const stepIndex = (name: string) => deploy.indexOf(`- name: ${name}`);

describe('deploy.yml', () => {
  it('finds its parts (so the checks below are not vacuous)', () => {
    expect(runBlocks().length).toBeGreaterThanOrEqual(6);
    expect(deploy).toContain('deploy.sh');
  });

  it('builds nothing and can write nothing to the registry: it deploys what CI published', () => {
    expect(deploy).not.toMatch(/docker (buildx )?build\b|build-push-action|packages: write/);
    expect(deploy).toMatch(/^permissions:\n {2}contents: read\n {2}packages: read\n/m);
  });

  it('names the environment, which is where production approval attaches, and offers only staging and production', () => {
    expect(deploy).toContain("environment: ${{ inputs.environment || 'staging' }}");
    expect(deploy).toContain('options: [staging, production]');
  });

  it('production is never automatic: the automatic trigger is staging, behind a switch, for a pushed commit that passed CI', () => {
    expect(deploy).toMatch(/vars\.AUTO_DEPLOY_STAGING == 'true'/);
    expect(deploy).toMatch(/workflow_run\.conclusion == 'success'/);
    expect(deploy).toMatch(/workflow_run\.event == 'push'/);
    expect(deploy).toMatch(/ENVIRONMENT: \$\{\{ inputs\.environment \|\| 'staging' \}\}/);
  });

  it('never cancels a deploy that is running (it could stop halfway through a migration), and queues per environment', () => {
    expect(deploy).toContain('cancel-in-progress: false');
    expect(deploy).not.toContain('cancel-in-progress: true');
    expect(deploy).toContain("group: deploy-${{ inputs.environment || 'staging' }}");
  });

  it('no expression is pasted into a script: inputs and secrets reach the shell as environment variables only', () => {
    for (const block of runBlocks()) expect(block).not.toContain('${{');
  });

  it('checks the host key instead of trusting it, everywhere it connects', () => {
    expect(deploy).not.toMatch(/StrictHostKeyChecking=(no|accept-new)/);
    expect([...deploy.matchAll(/StrictHostKeyChecking=yes/g)].length).toBe(3); // scp, migrate, rollout
  });

  it('refuses a tag that is not 12 hexadecimal characters, and refuses to run with an unset target', () => {
    expect(deploy).toContain('^[0-9a-f]{12}$');
    expect(deploy).toContain('Nothing was deployed. Not set for the');
  });

  it('the stages run in order, the files come from the commit being deployed, and the key is removed even on failure', () => {
    expect(stepIndex('Use the files of that commit')).toBeGreaterThan(-1);
    expect(stepIndex('Use the files of that commit')).toBeLessThan(
      stepIndex('Copy the script and compose file to the host'),
    );
    expect(stepIndex('Check the images exist, and record which bytes will run')).toBeLessThan(
      stepIndex('Migrate'),
    );
    expect(stepIndex('Migrate')).toBeLessThan(stepIndex('Roll out'));
    expect(deploy).toMatch(/- name: Remove the key\n {8}if: always\(\)/);
  });
});
