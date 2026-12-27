import Cart from "../models/Cart.js";
import Customer from "../models/Customer.js";
import Order from "../models/Order.js";
import PaymentSession from "../models/PaymentSession.js";
import { sendOrderNotifications } from "./gmailService.js";

const findOrCreatePaidOrder = async (paymentSession, customer) => {
  const existingOrder = paymentSession.order
    ? await Order.findById(paymentSession.order)
    : await Order.findOne({ paymentSession: paymentSession._id });
  if (existingOrder) return existingOrder;

  try {
    return await Order.create({
      customer: customer._id,
      paymentSession: paymentSession._id,
      country: paymentSession.delivery.country,
      address: paymentSession.delivery.address,
      additionalNote: paymentSession.delivery.additionalNote || "",
      products: paymentSession.products.map((item) => ({
        product: item.product,
        name: item.name,
        qty: item.qty,
        price: item.price,
      })),
      paymentMethod: "Online payment",
      paymentStatus: "Paid",
      orderStatus: "Pending",
      currency: paymentSession.currency,
    });
  } catch (error) {
    if (error?.code !== 11000) throw error;
    const duplicateOrder = await Order.findOne({ paymentSession: paymentSession._id });
    if (duplicateOrder) return duplicateOrder;
    throw error;
  }
};

export const fulfillPaidSriPaySession = async (paymentSessionId) => {
  const leaseExpiry = new Date(Date.now() - 2 * 60 * 1000);
  const paymentSession = await PaymentSession.findOneAndUpdate({
    _id: paymentSessionId,
    $or: [
      { fulfillmentStatus: { $ne: "processing" } },
      { processingStartedAt: { $lte: leaseExpiry } },
    ],
  }, {
    $set: { fulfillmentStatus: "processing", processingStartedAt: new Date() },
  }, { new: true });

  if (!paymentSession) {
    return { processing: true, order: await Order.findOne({ paymentSession: paymentSessionId }), emailDelivery: null };
  }

  try {
    const customer = await Customer.findById(paymentSession.customer);
    if (!customer) throw new Error("Customer account was not found for the paid session");

    const customerUpdate = await Customer.updateOne(
      { _id: customer._id, status: "ACTIVE" },
      { $set: {
        contactNumber: paymentSession.delivery.contactNumber,
        country: paymentSession.delivery.country,
        address: paymentSession.delivery.address,
      } },
      { runValidators: true },
    );
    if (customerUpdate.matchedCount !== 1) throw new Error("Customer account is not active for the paid order");

    const order = await findOrCreatePaidOrder(paymentSession, customer);
    if (!paymentSession.order || !paymentSession.order.equals(order._id)) paymentSession.order = order._id;

    if (!paymentSession.cartClearedAt) {
      const purchasedLines = paymentSession.products.map(({ product, qty }) => ({ product, qty }));
      await Cart.updateOne(
        { customer: paymentSession.customer },
        { $pull: { items: { $or: purchasedLines } } },
      );
      paymentSession.cartClearedAt = new Date();
    }

    const missingRoles = ["customer", "store"].filter((role) => !paymentSession.orderNotificationSent.includes(role));
    let emailResult = { sent: [], failures: [] };
    if (missingRoles.length) {
      emailResult = await sendOrderNotifications(order, customer, paymentSession.delivery.contactNumber, missingRoles);
      const sentRoles = emailResult.sent ?? [];
      if (sentRoles.length) {
        await PaymentSession.updateOne(
          { _id: paymentSession._id },
          { $addToSet: { orderNotificationSent: { $each: sentRoles } } },
        );
        paymentSession.orderNotificationSent.push(...sentRoles.filter((role) => !paymentSession.orderNotificationSent.includes(role)));
      }
      if (emailResult.failures?.length) {
        console.error(`SriPay order ${order._id} email delivery failed:`, emailResult.failures);
      }
    }

    paymentSession.fulfillmentStatus = "completed";
    paymentSession.processingStartedAt = null;
    paymentSession.checkoutLockCustomer = undefined;
    await paymentSession.save();

    return {
      processing: false,
      order,
      emailDelivery: {
        customerSent: paymentSession.orderNotificationSent.includes("customer"),
        companySent: paymentSession.orderNotificationSent.includes("store"),
        pending: ["customer", "store"].filter((role) => !paymentSession.orderNotificationSent.includes(role)),
      },
    };
  } catch (error) {
    await PaymentSession.updateOne(
      { _id: paymentSession._id, fulfillmentStatus: "processing" },
      { $set: { fulfillmentStatus: "pending", processingStartedAt: null } },
    ).catch((resetError) => console.error("Could not release SriPay fulfillment lock:", resetError?.message));
    throw error;
  }
};
