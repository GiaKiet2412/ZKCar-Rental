import mongoose from 'mongoose';
import Vehicle from '../models/Vehicle.js';
import { resolveBookingQuote, QuoteError } from '../services/pricing/bookingQuoteCalculator.js';

// Runs before createBooking. The booking amounts (rent, insurance, delivery, VAT) are
// computed on the server and REPLACE whatever the browser sent, so a customer can no
// longer change the price by editing the request. The client's fee numbers are only
// used to identify which valid option was selected (see resolveBookingQuote).
export const enforceServerQuote = async (req, res, next) => {
  try {
    const body = req.body || {};

    if (!mongoose.isValidObjectId(body.vehicleId)) {
      return res.status(400).json({ success: false, message: 'vehicleId không hợp lệ' });
    }

    const vehicle = await Vehicle.findById(body.vehicleId).select('pricePerHour');
    if (!vehicle) {
      return res.status(404).json({ message: 'Không tìm thấy xe' });
    }

    const pickupOption = body.pickupType === 'delivery' ? 'delivery' : 'self';
    const quote = resolveBookingQuote({
      pricePerHour: vehicle.pricePerHour,
      pickupDate: body.pickupDate,
      returnDate: body.returnDate,
      pickupOption,
      hasDeliveryLocation: typeof body.deliveryLocation === 'string' && body.deliveryLocation.trim() !== '',
      insurancePlan: body.insurancePlan === undefined ? undefined : String(body.insurancePlan),
      selfReturn: typeof body.selfReturn === 'boolean' ? body.selfReturn : undefined,
      clientInsuranceFee: body.insuranceFee,
      clientDeliveryFee: body.deliveryFee,
    });

    if (body.originalAmount !== undefined && Number(body.originalAmount) !== quote.rentFee) {
      console.warn(
        `Booking price mismatch for vehicle ${body.vehicleId}: client originalAmount=${body.originalAmount}, server rentFee=${quote.rentFee}`
      );
    }

    req.body = {
      ...body,
      originalAmount: quote.rentFee,
      insuranceFee: quote.insuranceFee,
      deliveryFee: quote.deliveryFee,
      VAT: quote.vat,
    };
    req.serverQuote = quote;
    return next();
  } catch (error) {
    if (error instanceof QuoteError) {
      return res.status(400).json({ success: false, message: error.message, code: error.code });
    }
    console.error('enforceServerQuote error:', error);
    return res.status(500).json({ success: false, message: 'Lỗi khi tính giá đặt xe' });
  }
};
