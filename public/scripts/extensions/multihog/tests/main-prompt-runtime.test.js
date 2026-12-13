import { expect, it, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
vi.mock('../narrative-hooks.js', () => ({ syncLocationMappingRuntime: vi.fn() }));
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({}) }));
import { createManagedMainRuntime } from '../../../multihog/main-prompt-runtime.js';
import { composePromptContributions } from '../../../multihog/prompt-snapshot.js';

it('installs one resolver that always reads committed mode and template selection', async () => {
    let values = { diceFunctionTool: true, customSysprompt: false };
    const register = vi.fn(), notify = vi.fn(), syncMapping = vi.fn();
    const load = vi.fn(async () => ({ 'sysprompt.txt': 'modern', 'sysprompt_legacy.txt': 'legacy' }));
    const compose = vi.fn((template, state) => template + ':' + state.diceFunctionTool);
    const refresh = createManagedMainRuntime({ load, read: () => values, register, notify, syncMapping, compose });
    await refresh();
    expect(register).toHaveBeenCalledOnce(); expect(notify).not.toHaveBeenCalled();
    const resolve = register.mock.calls[0][0];
    expect(resolve()).toEqual({ content: 'modern:true', readOnly: true });
    values = { ...values, diceFunctionTool: false }; await refresh();
    expect(resolve()).toEqual({ content: 'legacy:false', readOnly: true });
    values = { ...values, customSysprompt: true }; expect(resolve()).toBeNull();
    expect(load).toHaveBeenCalledOnce(); expect(register).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledOnce(); expect(syncMapping).toHaveBeenCalledTimes(2);
});
it('does not install a partial resolver when templates fail and allows a later retry', async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error('Missing template')).mockResolvedValue({ 'sysprompt.txt': 'ready' });
    const register = vi.fn(), notify = vi.fn();
    const refresh = createManagedMainRuntime({ load, read: () => ({}), register, notify, syncMapping: vi.fn() });
    await expect(refresh()).rejects.toThrow('Missing template');
    expect(register).not.toHaveBeenCalled(); expect(notify).not.toHaveBeenCalled();
    await refresh(); expect(register).toHaveBeenCalledOnce();
});

it('shows the same bench rule as Narrator and refreshes it from the committed trigger mode', async () => {
    const template = '<[PARTY]_mechanics><leaving_vs_benching>Only permanent departure needs annotation: write Left the party.</leaving_vs_benching></[PARTY]_mechanics>';
    let values = {};
    const register = vi.fn();
    const refresh = createManagedMainRuntime({ read: () => values, register, notify: vi.fn(), syncMapping: vi.fn(),
        load: async () => ({ 'sysprompt_legacy.txt': template }) });
    await refresh();
    const resolve = register.mock.calls[0][0];
    const inline = resolve().content;
    expect(inline).toContain('*(Benched: Name — task | ETA: 6h | DC: 14)*');
    expect(inline).toContain('Do NOT spontaneously return or unbench a benched party member.');
    expect(inline).toContain('physically travels to their location to intercept them early');
    expect(inline).not.toContain('Only permanent departure needs annotation');
    expect(inline).not.toContain('BenchPartyMember');
    expect(composePromptContributions({ managedMain: inline, benchTriggerMode: 'tag' }).contributions[0].content).toBe(inline);
    expect(composePromptContributions({ managedMain: inline }).contributions[0].content).toBe(inline);

    values = { benchTriggerMode: 'tool' };
    await refresh();
    const tool = resolve().content;
    expect(tool).toContain('call BenchPartyMember');
    expect(tool).not.toContain('ETA: 6h');
    expect(composePromptContributions({ managedMain: tool, benchTriggerMode: 'tool' }).contributions[0].content).toBe(tool);
    expect(composePromptContributions({ managedMain: tool }).contributions[0].content).toBe(tool);
    expect(composePromptContributions({ managedMain: tool, benchTriggerMode: null }).contributions[0].content).not.toContain('BenchPartyMember');
});
it('retires managed Main from installed runtime actions and never persists its derived text', () => {
    const runtime = readFileSync(new URL('../../../multihog/main-prompt-runtime.js', import.meta.url), 'utf8');
    expect(existsSync(new URL('../src/app/runtime-bridge.js', import.meta.url))).toBe(false);
    const entry = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    expect(entry).not.toContain('autoApplySysprompt');
    expect(runtime).not.toMatch(/saveSettings|localStorage|textarea|configureRuntimeActions/);
});
