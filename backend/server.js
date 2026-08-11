
const express = require('express');
const cors = require('cors');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const csv = require('csv-parser');
const mongoose = require('mongoose');
const Audit = require('./models/Audit'); // Ensure this file exists in backend/models/Audit.js

const app = express();
const PORT = process.env.PORT || 5000;

app.use(cors());
app.use(express.json());


const getLatestCSV = (dirPath) => {
    try {
        const files = fs.readdirSync(dirPath);
        const csvFiles = files.filter(f => f.startsWith('ppc_audit_') && f.endsWith('.csv'));
        if (csvFiles.length === 0) return null;
        csvFiles.sort((a, b) => fs.statSync(path.join(dirPath, b)).mtime.getTime() - fs.statSync(path.join(dirPath, a)).mtime.getTime());
        return path.join(dirPath, csvFiles[0]);
    } catch (err) {
        return null;
    }
};

app.post('/api/crawl', (req, res) => {
    const { url } = req.body;
    if (!url) return res.status(400).json({ error: 'URL is required' });

    console.log(`[*] Initiating crawl for: ${url}`);
    const sitePulseRoot = path.join(__dirname, '..');
    const scriptPath = path.join(sitePulseRoot, 'sitepulse.py');

    const pythonProcess = spawn('python', [scriptPath, url], {
        cwd: sitePulseRoot,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
    });

    let output = '';
    let errorOutput = '';

    pythonProcess.stdout.on('data', (data) => output += data.toString());
    pythonProcess.stderr.on('data', (data) => errorOutput += data.toString());

    pythonProcess.on('close', async (code) => {
        if (code === 0) {
            const latestCsv = getLatestCSV(sitePulseRoot);
            if (!latestCsv) {
                return res.status(200).json({ message: 'Crawl completed, but no CSV was found.', log: output, data: [] });
            }

            const results = [];
            fs.createReadStream(latestCsv)
                .pipe(csv())
                .on('data', (data) => results.push(data))
                .on('end', async () => {
                    try {
                        // Save audit results to MongoDB Atlas
                        const newAudit = new Audit({ url, results });
                        await newAudit.save();
                        console.log('[+] Audit successfully saved to MongoDB Atlas');

                        res.status(200).json({ 
                            message: 'Crawl completed and saved to database', 
                            log: output,
                            data: results 
                        });
                    } catch (dbError) {
                        console.error('[-] Error saving to database:', dbError);
                        res.status(500).json({ error: 'Failed to save to database', details: dbError.message });
                    }
                });
        } else {
            res.status(500).json({ error: 'Crawl failed', details: errorOutput });
        }
    });
});

app.listen(PORT, () => console.log(`[+] Backend server running on http://localhost:${PORT}`));