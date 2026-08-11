const mongoose = require('mongoose');

// This defines the structure of our saved audits
const auditSchema = new mongoose.Schema({
    url: {
        type: String,
        required: true
    },
    timestamp: {
        type: Date,
        default: Date.now
    },
    results: {
        type: Array, // We will store the parsed CSV JSON array here
        default: []
    }
});

module.exports = mongoose.model('Audit', auditSchema);
