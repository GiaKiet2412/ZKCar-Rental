import express from 'express';
import { getBookingQuote } from '../controllers/pricingController.js';

const router = express.Router();

router.post('/quote', getBookingQuote);

export default router;
