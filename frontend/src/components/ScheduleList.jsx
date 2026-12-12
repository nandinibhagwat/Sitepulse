import { FREQUENCIES } from '../frequencies';

const formatDate = (value) => new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export default function ScheduleList({ schedules, onRemove }) {
    return (
        <section className="card schedules" aria-labelledby="schedules-title">
            <h2 id="schedules-title">Scheduled scans</h2>
            <ul>
                {schedules.map((schedule) => (
                    <li key={schedule.id}>
                        <span className="history-host">{schedule.url}</span>
                        <span className="hint">{FREQUENCIES[schedule.every_days]} · up to {schedule.max_pages} pages</span>
                        {schedule.waiting_reason
                            ? <span className="badge warning">Waiting to start: {schedule.waiting_reason}</span>
                            : <span className="hint">Next scan: {formatDate(schedule.next_run_at)}</span>}
                        <button type="button" className="link" aria-label={`Remove the scheduled scan of ${schedule.url}`} onClick={() => onRemove(schedule.id)}>Remove</button>
                    </li>
                ))}
            </ul>
            <p className="hint">Removing a schedule keeps its past scans.</p>
        </section>
    );
}
