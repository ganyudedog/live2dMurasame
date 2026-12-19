export function commandPrincipal(scope) {
  if (scope.source === 'local' || (scope.verifiedPrivateOwner && scope.senderId && scope.source.startsWith('plugin:'))) {
    return 'local-owner';
  }
  return JSON.stringify([scope.source, scope.conversationId, scope.senderId ?? '']);
}
