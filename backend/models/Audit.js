const mongoose = require('mongoose');

const pageResultSchema = new mongoose.Schema({
    url: { type: String, required: true },
    status_code: { type: Number, default: 0 },
    response_time_ms: { type: Number, default: 0 },
    page_title: { type: String, default: 'Missing Title' },
    h1_present: { type: Boolean, default: false },
    meta_desc: { type: String, default: 'Missing' },
    has_analytics: { type: String, default: 'None' },
}, { _id: false });

const auditSchema = new mongoose.Schema({
    url: { type: String, required: true, trim: true },
    normalizedHost: { type: String, required: true, index: true },
    status: {
        type: String,
        enum: ['queued', 'running', 'completed', 'failed', 'cancelled'],
        default: 'queued',
        index: true,
    },
    maxPages: { type: Number, required: true, min: 1, max: 500 },
    maxDepth: { type: Number, required: true, min: 0, max: 10 },
    pagesDiscovered: { type: Number, default: 0, min: 0 },
    pagesCompleted: { type: Number, default: 0, min: 0 },
    error: { type: String, default: null },
    startedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    results: { type: [pageResultSchema], default: [] },
}, { timestamps: true, versionKey: false });

auditSchema.index({ createdAt: -1 });

module.exports = mongoose.model('Audit', auditSchema);
