import { createHash, randomUUID } from 'node:crypto';
import { loadMcpServers, persistMcpServers, upsertMcpServer, updateMcpServer, deleteMcpServer } from './mcp-registry.mjs';

const binding = server => createHash('sha256').update(JSON.stringify([server.name, server.command, server.args, ...(server.url ? [server.url, server.headers || {}] : [])])).digest('hex');
const recordFor = server => ({ binding: binding(server), env: server.env || {} });
const valid = (server, record) => record?.binding === binding(server) && record.env && typeof record.env === 'object' && !Array.isArray(record.env);

// The same OS credential adapter used for provider keys; no encryption keys or
// new secret files. Without a vault, new credentials live only in this instance.
export function createMcpRegistry(dataDir, keychain = null) {
  const session = new Map();
  const knownSecrets = new Set();
  let tail = Promise.resolve();
  const serial = fn => { const next = tail.then(fn); tail = next.catch(() => {}); return next; };
  const forget = async ref => {
    session.delete(ref);
    if (keychain?.delete) await keychain.delete(ref).catch(() => {});
  };
  async function save(servers, { migration = false } = {}) {
    const previous = await loadMcpServers(dataDir);
    const metadata = Object.create(null);
    const created = [];
    try {
      for (const [name, server] of Object.entries(servers)) {
        const env = server.env || {};
        const keys = Object.keys(env);
        const next = { ...server, env: {}, envKeys: keys.length ? keys : server.envKeys || [] };
        delete next.needsCredentials;
        if (keys.length) {
          const record = recordFor(server);
          let saved = server.credentialRef && (session.get(server.credentialRef) || await keychain?.read?.(server.credentialRef).catch(() => null));
          if (!valid(server, saved) || JSON.stringify(saved.env) !== JSON.stringify(env)) {
            const ref = `mcp_${randomUUID().replaceAll('-', '')}`;
            if (keychain) {
              try {
                created.push(ref);
                await keychain.write(ref, record);
                saved = await keychain.read(ref);
                if (!valid(server, saved) || JSON.stringify(saved.env) !== JSON.stringify(env)) throw new Error('Credential verification failed.');
              } catch {
                await forget(ref);
                // Never erase the only copy during legacy migration. The UI
                // reports this state until an OS vault is available.
                if (!migration) throw Object.assign(new Error('MCP credentials could not be saved to the OS credential store.'), { code: 'MCP_CREDENTIAL_WRITE_FAILED', status: 503 });
                next.env = env; next.credentialStorage = 'legacy-file';
                metadata[name] = next;
                continue;
              }
              next.credentialStorage = 'keychain';
            } else if (server.credentialStorage === 'legacy-file' && previous[name]?.env && JSON.stringify(previous[name].env) === JSON.stringify(env)) {
              next.env = env; next.credentialStorage = 'legacy-file';
              metadata[name] = next;
              continue;
            } else {
              session.set(ref, record); created.push(ref);
              next.credentialStorage = 'session';
            }
            next.credentialRef = ref;
          } else next.credentialStorage = session.has(server.credentialRef) ? 'session' : 'keychain';
        } else if (!next.envKeys.length) {
          delete next.credentialRef;
          next.credentialStorage = 'none';
        }
        metadata[name] = next;
      }
      await persistMcpServers(dataDir, metadata, { allowLegacy: true });
    } catch (error) {
      for (const ref of created) await forget(ref);
      throw error;
    }
    const active = new Set(Object.values(metadata).map(s => s.credentialRef).filter(Boolean));
    for (const old of Object.values(previous)) if (old.credentialRef && !active.has(old.credentialRef)) await forget(old.credentialRef);
    for (const [name, server] of Object.entries(servers)) {
      Object.assign(server, metadata[name], { env: server.env });
      for (const secret of Object.values(server.env || {})) if (secret) knownSecrets.add(secret);
    }
  }
  async function load() {
    const servers = await loadMcpServers(dataDir);
    let legacy = false;
    for (const server of Object.values(servers)) {
      if (Object.keys(server.env || {}).length) { server.credentialStorage = 'legacy-file'; legacy = true; }
      else if (server.envKeys?.length) {
        const record = session.get(server.credentialRef) || (server.credentialRef && await keychain?.read?.(server.credentialRef).catch(() => null));
        if (valid(server, record)) { server.env = record.env; server.credentialStorage = session.has(server.credentialRef) ? 'session' : 'keychain'; }
        else { server.needsCredentials = true; server.credentialStorage = 'unavailable'; }
      }
      for (const secret of Object.values(server.env || {})) if (secret) knownSecrets.add(secret);
    }
    if (legacy && keychain) {
      try { await save(servers, { migration: true }); } catch { /* Existing plaintext remains intact, visibly marked legacy. */ }
    }
    return servers;
  }
  const io = { load, persist: save };
  return {
    load: () => serial(load),
    upsert: input => serial(() => upsertMcpServer(dataDir, input, io)),
    update: (name, patch) => serial(() => updateMcpServer(dataDir, name, patch, io)),
    delete: name => serial(() => deleteMcpServer(dataDir, name, io)),
    // Import batches share the same mutation queue and never overwrite a newer
    // credential record with a stale load from a concurrent settings request.
    import: records => serial(async () => {
      const servers = await load(); let count = 0;
      for (const record of records) if (!Object.hasOwn(servers, record.name)) { servers[record.name] = record; count++; }
      if (count) await save(servers);
      return count;
    }),
    secrets: () => [...knownSecrets],
    clearTransient: () => serial(() => { session.clear(); knownSecrets.clear(); }),
  };
}
