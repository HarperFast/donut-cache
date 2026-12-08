import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import { siteResponse } from './fixtureSite.ts';

export interface FixtureOrigin {
	server: Server;
	requests: { url: string; identity: string | undefined }[];
}

// The example site over https, as Harper requires of an origin; certificate and key are PEM files.
export function startFixtureOrigin(port: number, certFile: string, keyFile: string, identityHeader: string): Promise<FixtureOrigin> {
	const requests: FixtureOrigin['requests'] = [];
	const server = createServer({ cert: readFileSync(certFile), key: readFileSync(keyFile) }, (request, response) => {
		const url = new URL(request.url ?? '/', `https://localhost:${port}`);
		const identity = request.headers[identityHeader];
		requests.push({ url: url.href, identity: Array.isArray(identity) ? identity[0] : identity });
		const { status, contentType, body } = siteResponse(url);
		response.writeHead(status, { 'content-type': contentType });
		response.end(body);
	});
	return new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(port, '127.0.0.1', () => resolve({ server, requests }));
	});
}
