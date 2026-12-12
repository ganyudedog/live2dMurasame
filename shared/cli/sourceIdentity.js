/** Stable identities for persisted channel records across the Feishu source rename. */
export const canonicalCommandSource = source => source === 'feishu' ? 'plugin:live2d.feishu' : source;
export const commandSourceIdentities = source => canonicalCommandSource(source) === 'plugin:live2d.feishu'
  ? ['plugin:live2d.feishu', 'feishu'] : [source];
