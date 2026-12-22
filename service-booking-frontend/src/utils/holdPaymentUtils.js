// Phí giữ chỗ được trừ vào tiền thuê, không trừ vào tiền thế chấp (khớp sổ thu chi ở backend).
export const getDueAtPickup = (rentalAmount, depositAmount, holdFee) => {
  const rental = Math.max(rentalAmount - holdFee, 0);
  return { rental, deposit: depositAmount, total: rental + depositAmount };
};
