import { moduleMeta } from '../../core/define.js';
import { wakeWeekly } from './lib/meetings.js';

export default moduleMeta({
  name: 'team',
  title: 'Team tools',
  description: 'Team tools: account links, standups, meetings, deadlines, sprint, and progress.',
  startsOff: true,
  turnedOn: wakeWeekly,
});
