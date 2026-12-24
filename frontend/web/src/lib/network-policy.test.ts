import { expect, it } from 'vitest';
import { nextNetworkProfile, type NetworkProfile } from './network-policy';
it('reduces video quality on poor connectivity without pausing cameras or shares', () => {
    const streak = { good: 0, poor: 0 };
    let profile: NetworkProfile = 'good';
    const sample = (status: 'good' | 'poor' | 'unknown') => profile = nextNetworkProfile(status, profile, false, streak);
    expect(sample('poor')).toBe('poor');
    expect(sample('poor')).toBe('poor');
    expect(sample('poor')).toBe('poor');
    expect(sample('good')).toBe('poor');
    expect(sample('unknown')).toBe('poor');
    expect(sample('good')).toBe('poor');
    expect(sample('good')).toBe('poor');
    expect(sample('good')).toBe('good');
});
it('never overrides explicit Audio-only even on a recovered connection', () => {
    const streak = { good: 10, poor: 0 };
    expect(nextNetworkProfile('good', 'audio-only', true, streak)).toBe('audio-only');
});
