import mongoose from 'mongoose';
import Vehicle from '../models/Vehicle.js';
import { calculateBookingQuote, QuoteError } from '../services/pricing/bookingQuoteCalculator.js';

// POST /api/pricing/quote
// Public, read-only: returns a price breakdown computed on the server.
// It does not create or modify any data.
export const getBookingQuote = async (req, res) => {
  try {
    const {
      vehicleId,
      pickupDate,
      returnDate,
      insurancePlan,
      pickupOption,
      selfReturn,
      deliveryLocation,
    } = req.body || {};

    if (!mongoose.isValidObjectId(vehicleId)) {
      return res.status(400).json({ message: 'vehicleId không hợp lệ' });
    }

    const vehicle = await Vehicle.findById(vehicleId).select('pricePerHour');
    if (!vehicle) {
      return res.status(404).json({ message: 'Không tìm thấy xe' });
    }

    const quote = calculateBookingQuote({
      pricePerHour: vehicle.pricePerHour,
      pickupDate,
      returnDate,
      insurancePlan: insurancePlan === undefined ? undefined : String(insurancePlan),
      pickupOption: pickupOption === 'delivery' ? 'delivery' : 'self',
      selfReturn: selfReturn === true,
      hasDeliveryLocation: typeof deliveryLocation === 'string' && deliveryLocation.trim() !== '',
    });

    return res.json({ quote });
  } catch (error) {
    if (error instanceof QuoteError) {
      return res.status(400).json({ message: error.message, code: error.code });
    }
    console.error('getBookingQuote error:', error);
    return res.status(500).json({ message: 'Không thể tính giá' });
  }
};
