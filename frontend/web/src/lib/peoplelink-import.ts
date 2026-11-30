export type DialMode = 'registered' | 'sip-ip' | 'h323-alias';
export type PeopleLinkRow = { extension: string; name: string; deviceIp: string; dialMode: DialMode | ''; h323Alias: string };

export function parsePeopleLink(text: string): PeopleLinkRow[] {
    if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(text)) throw new Error('XML document types and entities are unsupported.');
    const xml = new DOMParser().parseFromString(text, 'application/xml');
    if (xml.documentElement.localName !== 'users' || xml.querySelector('parsererror')) {
        throw new Error('Choose the USER_LIST.conf XML file from the PeopleLink backup.');
    }
    const entries = Array.from(xml.documentElement.children);
    if (!entries.length || entries.length > 100 || entries.some(node => node.localName !== 'user')) {
        throw new Error('The PeopleLink file must contain 1–100 user entries.');
    }
    return entries.map(node => {
        const field = (tag: string) => Array.from(node.children).find(child => child.localName === tag && child.childElementCount === 0)?.textContent?.trim() ?? '';
        const extension = field('number');
        return { extension, name: field('name'), deviceIp: field('ip'), dialMode: '', h323Alias: extension };
    });
}

export function reviewPeopleLink(rows: PeopleLinkRow[], existing: { extension: string; deviceIp?: string }[], selected: boolean[]) {
    const frequencies = new Map<string, number>();
    const ips = new Set(existing.map(device => device.deviceIp));
    const extensions = new Set(existing.map(device => device.extension));
    const allNumbers = new Map<string, number>();
    const ipCounts = new Map<string, number>();
    rows.forEach((row, index) => {
        allNumbers.set(row.extension, (allNumbers.get(row.extension) ?? 0) + 1);
        if (selected[index]) frequencies.set(row.extension, (frequencies.get(row.extension) ?? 0) + 1);
        ipCounts.set(row.deviceIp, (ipCounts.get(row.deviceIp) ?? 0) + 1);
    });
    return rows.map(row => {
        const duplicate = extensions.has(row.extension) || (frequencies.get(row.extension) ?? 0) > 1;
        const invalid = !/^\d{3,10}$/.test(row.extension) || !row.name || row.name.length > 100;
        const badIp = row.deviceIp && !validIp(row.deviceIp);
        const missingTarget = row.dialMode === 'sip-ip' && !row.deviceIp;
        const badAlias = row.dialMode === 'h323-alias' && (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(row.h323Alias) || validIp(row.h323Alias));
        return {
            error: invalid ? 'Check the room name and number.' : duplicate ? 'Duplicate room number.' : !row.dialMode ? 'Confirm the protocol.' :
                badIp ? 'Check the device IP.' : missingTarget ? 'Enter the device IP.' : badAlias ? 'Enter a valid H.323 alias.' : '',
            repeatedNumber: (allNumbers.get(row.extension) ?? 0) > 1,
            repeatedIp: Boolean(row.deviceIp && (ips.has(row.deviceIp) || (ipCounts.get(row.deviceIp) ?? 0) > 1)),
        };
    });
}

function validIp(value: string) {
    if (/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(value)) {
        return value.split('.').every(part => Number(part) < 256);
    }
    if (!value.includes(':') || !/^[0-9a-f:.]+$/i.test(value)) return false;
    try { return Boolean(new URL(`http://[${value}]`).hostname); } catch { return false; }
}
