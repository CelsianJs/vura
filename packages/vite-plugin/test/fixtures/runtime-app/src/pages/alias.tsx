import { echo } from '@/actions/parity';
export const page = { mode: 'hybrid' };
export default function Alias() { return <button onClick={() => echo('clicked')}>alias-page</button>; }
