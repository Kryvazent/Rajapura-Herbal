import mongoose from "mongoose";

const paymentSessionSchema = new mongoose.Schema({
  customer: { type: mongoose.Schema.Types.ObjectId, ref: "Customer", required: true, index: true },
  checkoutLockCustomer: { type: mongoose.Schema.Types.ObjectId, ref: "Customer", unique: true, sparse: true },
  sessionId: { type: String, unique: true, sparse: true },
  token: { type: String, default: "" },
  merchantOrderReference: { type: String, required: true, unique: true },
  checkoutUrl: { type: String, default: "" },
  amount: { type: String, required: true },
  currency: { type: String, enum: ["LKR", "USD"], required: true },
  expiresAt: { type: Date },
  providerPaymentStatus: { type: String, default: "unknown" },
  sessionState: { type: String, default: "active" },
  paymentMethod: { type: String, default: "" },
  paymentReference: { type: String, default: "" },
  paidAt: { type: String, default: "" },
  latestInquiry: { type: mongoose.Schema.Types.Mixed, default: null },
  close: { type: mongoose.Schema.Types.Mixed, default: null },
  creationStatus: { type: String, enum: ["creating", "created", "failed", "uncertain"], default: "creating" },
  fulfillmentStatus: { type: String, enum: ["pending", "processing", "completed"], default: "pending" },
  processingStartedAt: { type: Date, default: null },
  order: { type: mongoose.Schema.Types.ObjectId, ref: "Order", default: null },
  orderNotificationSent: [{ type: String, enum: ["customer", "store"] }],
  cartClearedAt: { type: Date, default: null },
  cleanupLeaseUntil: { type: Date, default: null },
  supersededAt: { type: Date, default: null },
  delivery: {
    address: { type: String, required: true, trim: true },
    country: { type: String, required: true, trim: true },
    contactNumber: { type: String, required: true, trim: true },
    additionalNote: { type: String, trim: true, maxlength: 1000, default: "" },
  },
  products: [{
    product: { type: mongoose.Schema.Types.ObjectId, ref: "Product", required: true },
    name: { type: String, required: true },
    qty: { type: Number, min: 1, required: true },
    price: { type: Number, min: 0, required: true },
  }],
}, { timestamps: true });

export default mongoose.model("PaymentSession", paymentSessionSchema);
