// The text a wallet signs to prove control. The wallet app rebuilds it from its own data, so the
// service cannot get a signature for another alias, descriptor or address.
export const NETWORK_NAME = 'bitcoin-mainnet'

/** One line, so copying it between devices cannot change its line endings. */
export const proofMessage = ({ alias, hash, index, address, nonce, expiresAt }) =>
  [
    'SatsPath: receive Bitcoin at this alias',
    `domain=${alias.slice(alias.indexOf('@') + 1)}`,
    `alias=${alias}`,
    `network=${NETWORK_NAME}`,
    'action=authorize-onchain-destination',
    `descriptor-sha256=${hash}`,
    `index=${index}`,
    `address=${address}`,
    `nonce=${nonce}`,
    `expires=${new Date(expiresAt).toISOString()}`,
  ].join(' | ')
