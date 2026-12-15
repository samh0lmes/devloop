import { createServer, type Server } from 'node:http';
import { existsSync } from 'node:fs';
import type { AddressInfo } from 'node:net';

export const chromeInstalled = process.platform === 'darwin'
  ? existsSync('/Applications/Google Chrome.app')
  : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'].some(existsSync);

const page = '<form method="post" action="/users/sign_in"><input id="user_email_address" name="email"><input id="user_password" name="password" type="password"><input type="submit" value="Sign in"></form>';

/** A local stand-in for an app: a sign-in form that sets an HttpOnly session cookie. */
export async function loginServer(accept: { email: string; password: string }, session: string) {
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname === '/up') return void res.writeHead(200).end('ok');
    if (req.method === 'POST' && url.pathname === '/users/sign_in') {
      let body = '';
      req.on('data', (chunk) => body += chunk);
      req.on('end', () => {
        const form = new URLSearchParams(body);
        if (form.get('email') === accept.email && form.get('password') === accept.password)
          return void res.writeHead(302, { 'Set-Cookie': 'sid=' + session + '; HttpOnly; Path=/', Location: '/labels' }).end();
        res.writeHead(422, { 'Content-Type': 'text/html' }).end(page);
      });
      return;
    }
    if (url.pathname === '/users/sign_in') return void res.writeHead(200, { 'Content-Type': 'text/html' }).end(page);
    if (url.pathname === '/labels' && (req.headers.cookie ?? '').includes('sid=' + session))
      return void res.writeHead(200, { 'Content-Type': 'text/html' }).end('<h1>Labels</h1>');
    res.writeHead(302, { Location: '/users/sign_in' }).end();
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  return { origin, close: () => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }) };
}

export const form = {
  path: '/users/sign_in', emailSelector: '#user_email_address', passwordSelector: '#user_password',
  submitSelector: 'input[type="submit"]', signInPath: 'sign_in',
};
