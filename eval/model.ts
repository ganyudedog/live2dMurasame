import * as scenario from 'registered-case';
import { observed } from './observations';
import { fixtureCall, fixtureStream, fixtureText } from '../test/piModelFixture';
let round = 0;
let delegated = false;
let releaseChild!: () => void;
const channelAccepted = new Promise<void>(resolve => { releaseChild = resolve; });
export const acceptInitialReply = () => releaseChild();

export const stream = fixtureStream(async request => {
  if (scenario.entry !== 'channel.turn' && scenario.entry !== 'task-report') throw Error('Unexpected Pi model call');
  const names = request.tools.map(tool => tool.function.name);
  observed.toolCatalogs.push(names);
  if (scenario.entry === 'channel.turn') {
    if (names.includes('delegate_skill')) {
      if (!delegated) { delegated = true; return fixtureCall('delegate_skill', { task: scenario.input.text }); }
      if (!request.messages.some(message => message.role === 'toolResult' && JSON.stringify(message).includes('settlements'))) return fixtureText(scenario.doubles.initialReply);
      observed.questions.push(scenario.input.text);
      observed.toolContexts.push(JSON.stringify(request.messages));
      return fixtureText(scenario.doubles.reply);
    }
    await channelAccepted;
    const call = scenario.doubles.modelCalls[round++];
    if (call === undefined) throw Error('Unexpected child model call');
    return call ? fixtureCall(call.name, call.args) : fixtureText(JSON.stringify(scenario.doubles.command?.result));
  }
  const call = scenario.doubles.modelCalls[round++];
  if (call === undefined) throw Error('Unexpected report model call');
  if (call) return fixtureCall(call.name, call.args);
  observed.questions.push(scenario.input.detail);
  observed.toolContexts.push(JSON.stringify(request.messages));
  return fixtureText(scenario.doubles.reply);
});
export default class OfflineModel {
  constructor() { throw Error('Unexpected direct model client'); }
}
export function requestStructuredLLM(): never { throw Error('Unexpected structured model call'); }
