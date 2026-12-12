import { useState } from 'react';
import { authenticate } from '../api';

export default function AuthForm({ onSignedIn }) {
    const [mode, setMode] = useState('login');
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);
    const isLogin = mode === 'login';

    const submit = async (event) => {
        event.preventDefault();
        setBusy(true);
        setError('');
        try { onSignedIn((await authenticate(mode, email, password)).token); }
        catch (err) { setError(err.message); setBusy(false); }
    };

    return (
        <form className="card auth" onSubmit={submit}>
            <h2>{isLogin ? 'Sign in' : 'Create account'}</h2>
            <label>Email
                <input type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} required />
            </label>
            <label>Password
                <input type="password" autoComplete={isLogin ? 'current-password' : 'new-password'} value={password}
                    onChange={(event) => setPassword(event.target.value)} minLength={12} required />
            </label>
            {!isLogin && <p className="hint">Use at least 12 characters.</p>}
            {error && <p className="error" role="alert">{error}</p>}
            <button type="submit" disabled={busy}>{isLogin ? 'Sign in' : 'Create account'}</button>
            <button type="button" className="link" onClick={() => { setMode(isLogin ? 'register' : 'login'); setError(''); }}>
                {isLogin ? 'Create an account' : 'I already have an account'}
            </button>
        </form>
    );
}
