// Makes an API token for the config file (`api.tokens`): prints the token,
// to give to the tool that uses it, and the SHA-256 hash, which is all the
// config file holds.
//   docker run --rm ghcr.io/vandermerkprojects/pihole-fleet node dist/server/new-token.js
//   node dist/server/new-token.js 'pft_…'   (the hash of an existing token)
import { API_TOKEN_PREFIX } from '../shared/api.js';
import { hashToken, newToken } from './api/tokens.js';

const given: string | undefined = process.argv.at(2);
if (given !== undefined && !given.startsWith(API_TOKEN_PREFIX)) {
  console.error(`API tokens start with ${API_TOKEN_PREFIX}.`);
  process.exit(1);
}
const { token, sha256 } = given ? { token: given, sha256: hashToken(given) } : newToken();
if (!given) {
  console.error('Token (give it to the tool that calls the API; it is not shown again):');
  console.log(token);
}
console.error('sha256 for the config file:');
console.log(sha256);
