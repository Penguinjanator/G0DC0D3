// Test-only egress guard: permit loopback integration fixtures, never remote APIs.
import net from 'node:net';
import {syncBuiltinESMExports} from 'node:module';
const local = host => ['127.0.0.1','localhost','::1','[::1]'].includes(String(host).toLowerCase());
const reject = host => Object.assign(new Error(`Hermetic widget validation blocked non-loopback network: ${host}`),{code:'HERMETIC_EGRESS_BLOCKED'});
const connect=net.Socket.prototype.connect;
net.Socket.prototype.connect=function(...args) {
  const opts=Array.isArray(args[0]) ? args[0][0] : args[0];
  const host=opts&&typeof opts==='object' ? opts.host||'localhost' : typeof args[1]==='string' ? args[1] : 'localhost';
  if (!local(host)) throw reject(host);
  return connect.apply(this,args);
};
const fetch=globalThis.fetch;
globalThis.fetch=(input,opts)=>{
  const url=new URL(typeof input==='string'||input instanceof URL ? input : input.url);
  if (!local(url.hostname)) return Promise.reject(reject(url.hostname));
  return fetch(input,opts);
};
syncBuiltinESMExports();
