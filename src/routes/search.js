const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middlewares/authMiddleware');
const { globalSearch } = require('../controllers/searchController');

// GET /zakoota-api/search?q=keyword&from=YYYY-MM-DD&to=YYYY-MM-DD
router.get('/', requireAuth, globalSearch);

module.exports = router;
