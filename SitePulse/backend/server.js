const express = require('express');
const cors = require('cors');
const { spawn } = require('child_process');
const path = require('path'); // Ensure Node can resolve file paths

const app = express();
const PORT = process.env.PORT || 5000;

app.use(cors());
app.use(express.json());

app.get('/api/health', (req, res) => {
    res.status(200).json({ status: 'SitePulse API is running' });
});

app.post('/api/crawl', (req, res) => {
    const { url } = req.body;

    if (!url) {
        return res.status(400).json({ error: 'URL is required' });
    }

    console.log(`[*] Initiating crawl for: ${url}`);

    // --- 1. Define the root directory (Fixes the ReferenceError) ---
    const sitePulseRoot = path.join(__dirname, '..');
    
    // --- 2. Define the exact path to the Python script ---
    const scriptPath = path.join(sitePulseRoot, 'sitepulse.py');

    // --- 3. Spawn process with correct working directory and UTF-8 encoding ---
    const pythonProcess = spawn('python', [scriptPath, url], {
        cwd: sitePulseRoot, // Ensures Python finds the 'engine' module
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' } // Prevents Unicode/Emoji crashes
    });

    let output = '';
    let errorOutput = '';

    pythonProcess.stdout.on('data', (data) => {
        output += data.toString();
        console.log(data.toString());
    });

    pythonProcess.stderr.on('data', (data) => {
        errorOutput += data.toString();
        console.error(`[Python Error]: ${data}`);
    });

    pythonProcess.on('close', (code) => {
        console.log(`[*] Python process exited with code ${code}`);
        if (code === 0) {
            res.status(200).json({ 
                message: 'Crawl completed successfully', 
                log: output 
            });
        } else {
            res.status(500).json({ 
                error: 'Crawl failed', 
                details: errorOutput || 'Unknown error occurred' 
            });
        }
    });
});

app.listen(PORT, () => {
    console.log(`[+] Backend server running on http://localhost:${PORT}`);
});