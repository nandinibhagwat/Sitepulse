import { useState } from 'react';

const CrawlerDashboard = () => {
    const [url, setUrl] = useState('');
    const [status, setStatus] = useState('');
    const [log, setLog] = useState('');
    const [auditData, setAuditData] = useState([]); 
    const [isLoading, setIsLoading] = useState(false);

    const handleCrawl = async (e) => {
        e.preventDefault();
        setIsLoading(true);
        setStatus('🚀 Initializing Engine... this might take a moment.');
        setLog('');
        setAuditData([]); 

        try {
            const response = await fetch('http://localhost:5000/api/crawl', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ url }),
            });

            const data = await response.json();

            if (response.ok) {
                setStatus(`✅ ${data.message}`);
                setLog(data.log); 
                
                if (data.data && data.data.length > 0) {
                    setAuditData(data.data); 
                }
            } else {
                setStatus(`❌ ${data.error}`);
                setLog(data.details || 'Check backend logs for details.'); 
            }
        } catch (error) {
            setStatus('❌ Network Error: Is the Node server running?');
        } finally {
            setIsLoading(false);
        }
    };

    // --- NEW: Function to generate and download a CSV file ---
    const downloadCSV = () => {
        if (auditData.length === 0) return;
        
        const headers = Object.keys(auditData[0]).join(',');
        const rows = auditData.map(row => 
            Object.values(row).map(val => `"${val}"`).join(',')
        ).join('\n');
        
        const csvContent = `${headers}\n${rows}`;
        const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
        const link = document.createElement('a');
        
        link.href = URL.createObjectURL(blob);
        link.download = `SitePulse_Audit_${new Date().getTime()}.csv`;
        link.click();
    };

    // --- NEW: Helper function to color-code table cells ---
    const formatCell = (val) => {
        const text = String(val).toLowerCase();
        if (text === 'missing' || text === 'false' || text === 'error') {
            return <span style={{ backgroundColor: '#ffeeba', color: '#dc3545', padding: '4px 8px', borderRadius: '4px', fontWeight: 'bold' }}>{val}</span>;
        }
        if (text === 'found' || text === 'true' || text === 'ok') {
            return <span style={{ backgroundColor: '#d4edda', color: '#28a745', padding: '4px 8px', borderRadius: '4px', fontWeight: 'bold' }}>{val}</span>;
        }
        return val;
    };

    return (
        <div style={{ padding: '2rem', maxWidth: '1000px', margin: '0 auto', fontFamily: 'sans-serif' }}>
            <h2>SitePulse SEO/PPC Auditor</h2>
            
            <form onSubmit={handleCrawl} style={{ display: 'flex', gap: '10px', marginBottom: '20px' }}>
                <input 
                    type="url" 
                    placeholder="Enter URL to audit (e.g., https://books.toscrape.com)" 
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                    style={{ flex: 1, padding: '10px', fontSize: '16px', borderRadius: '4px', border: '1px solid #ccc' }}
                    required
                />
                <button 
                    type="submit" 
                    disabled={isLoading}
                    style={{ padding: '10px 20px', fontSize: '16px', cursor: isLoading ? 'not-allowed' : 'pointer', backgroundColor: '#007bff', color: 'white', border: 'none', borderRadius: '4px' }}
                >
                    {isLoading ? 'Scanning...' : 'Audit Site'}
                </button>
            </form>

            {status && (
                <div style={{ padding: '15px', backgroundColor: '#f8f9fa', borderRadius: '5px', marginBottom: '20px', borderLeft: '4px solid #007bff' }}>
                    <strong>Status:</strong> {status}
                </div>
            )}

            {/* --- UPDATED: Data Table with Export Button and Badges --- */}
            {auditData.length > 0 && (
                <div style={{ marginTop: '20px', overflowX: 'auto' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
                        <h3 style={{ margin: 0 }}>Audit Results</h3>
                        <button 
                            onClick={downloadCSV}
                            style={{ padding: '8px 15px', backgroundColor: '#28a745', color: 'white', border: 'none', borderRadius: '4px', cursor: 'pointer', fontWeight: 'bold' }}
                        >
                            ⬇ Download CSV Report
                        </button>
                    </div>
                    
                    <table style={{ width: '100%', borderCollapse: 'collapse', boxShadow: '0 0 10px rgba(0,0,0,0.1)' }}>
                        <thead>
                            <tr style={{ backgroundColor: '#007bff', color: 'white', textAlign: 'left' }}>
                                {Object.keys(auditData[0]).map((key) => (
                                    <th key={key} style={{ padding: '12px', border: '1px solid #dee2e6' }}>{key}</th>
                                ))}
                            </tr>
                        </thead>
                        <tbody>
                            {auditData.map((row, index) => (
                                <tr key={index} style={{ backgroundColor: index % 2 === 0 ? '#ffffff' : '#f8f9fa' }}>
                                    {Object.values(row).map((val, i) => (
                                        <td key={i} style={{ padding: '12px', border: '1px solid #dee2e6' }}>
                                            {formatCell(val)}
                                        </td>
                                    ))}
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}

            {log && (
                <div style={{ marginTop: '30px' }}>
                    <h3>Raw Engine Output:</h3>
                    <pre style={{ backgroundColor: '#1e1e1e', color: '#00ff00', padding: '15px', borderRadius: '5px', overflowX: 'auto', whiteSpace: 'pre-wrap', fontSize: '13px' }}>
                        {log}
                    </pre>
                </div>
            )}
        </div>
    );
};

export default CrawlerDashboard;