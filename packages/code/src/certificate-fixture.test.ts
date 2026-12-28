import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** A certificate for `hosts` from an authority that only this test trusts. */
export async function certify(directory: string, hosts: string[]): Promise<{ authority: string; key: string; cert: string }> {
    const at = (name: string) => join(directory, name);
    const openssl = (...args: string[]) => execFileSync('openssl', args, { stdio: 'ignore' });
    await writeFile(at('ca.cnf'), [
        '[req]', 'distinguished_name=dn', 'x509_extensions=ca', 'prompt=no', '[dn]', 'CN=test authority', '[ca]',
        'basicConstraints=critical,CA:TRUE', 'keyUsage=critical,keyCertSign,cRLSign', 'subjectKeyIdentifier=hash', '',
    ].join('\n'));
    await writeFile(at('leaf.ext'), `subjectAltName=${hosts.map(host => `DNS:${host}`).join(',')}\nextendedKeyUsage=serverAuth\n`);
    openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-config', at('ca.cnf'), '-keyout', at('ca.key'), '-out', at('ca.pem'));
    openssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', `/CN=${hosts[0]}`, '-keyout', at('leaf.key'), '-out', at('leaf.csr'));
    openssl('x509', '-req', '-in', at('leaf.csr'), '-CA', at('ca.pem'), '-CAkey', at('ca.key'), '-CAcreateserial', '-days', '2', '-extfile', at('leaf.ext'), '-out', at('leaf.pem'));
    const [authority, key, cert] = await Promise.all(['ca.pem', 'leaf.key', 'leaf.pem'].map(name => readFile(at(name), 'utf8')));
    return { authority, key, cert };
}
