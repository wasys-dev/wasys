// SPDX-License-Identifier: MIT
export const digest = /^sha256:[0-9a-f]{64}$/;
export function reference(input) {
  const name = input.trim().replace(/^(?:index\.)?docker\.io\//, '');
  if (name.length > 420) throw Error('Image name is too long');
  const match =
    /^([a-z0-9]+(?:(?:[._]|__|-+|\/)[a-z0-9]+)*)(?::([\w][\w.-]{0,127}))?(?:@(sha256:[0-9a-f]{64}))?$/.exec(
      name,
    );
  if (!match || match[1].length > 200 || (match[1].split('/')[0].includes('.') && match[1].includes('/')))
    throw Error('Enter a public Docker Hub name, such as alpine:3.21');
  return {
    repo: match[1].includes('/') ? match[1] : 'library/' + match[1],
    ref: match[3] || match[2] || 'latest',
  };
}
