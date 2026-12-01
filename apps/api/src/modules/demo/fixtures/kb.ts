import type { FixtureArticle } from './types.js';

/*
 * Help-centre articles for the demo workspace. Invented sample data: "Kettle & Co." is a
 * fictional kitchenware shop, and every policy, number and menu path below is made up.
 */

export const DEMO_ARTICLES: readonly FixtureArticle[] = [
  {
    key: 'kb01',
    title: 'Returns and refunds policy',
    collectionName: 'Orders & delivery',
    tags: ['returns', 'refunds'],
    verifiedPolicy: true,
    body: `## Returning an item

You can return most items within 30 days of delivery for a full refund. Items must be unused and in their original packaging. Opened consumables such as cleaning products and Kettle Club food items cannot be returned.

## How to start a return

1. Go to Account > Orders and choose the order.
2. Select Return items, then pick the items and a reason.
3. Print the prepaid return label we email you, or show the return code at a drop-off point.
4. Send the parcel within 7 days of starting the return.

## When you get your money back

We inspect returned items within 3 working days of receiving them. Refunds go back to the original payment method. Your bank may take a further 5 to 7 working days to show the refund.

Return delivery is free for faulty or damaged items. For change-of-mind returns, a return fee of 99 rupees is taken from the refund.`,
  },
  {
    key: 'kb02',
    title: 'Delivery times and tracking',
    collectionName: 'Orders & delivery',
    tags: ['delivery', 'tracking'],
    verifiedPolicy: true,
    body: `## Delivery times

Standard delivery takes 3 to 5 working days. Express delivery takes 1 to 2 working days and is available at checkout for most items. Orders placed before 2 pm on a working day are dispatched the same day. Standard delivery is free on orders over 1500 rupees.

## Tracking your order

When your order is dispatched, we send a confirmation email with a tracking number. You can see the latest tracking status in Account > Orders. Tracking can take up to 24 hours to update after dispatch.

## If your order is late

If your order has not arrived 2 working days after the estimated delivery date, contact us and we will open an investigation with the courier. Investigations usually take up to 5 working days. If the parcel is confirmed lost, we send a replacement or a full refund, whichever you prefer.`,
  },
  {
    key: 'kb03',
    title: 'Damaged or missing items',
    collectionName: 'Orders & delivery',
    tags: ['damaged', 'missing'],
    body: `## Damaged items

If an item arrives damaged, tell us within 7 days of delivery. Send a photo of the damaged item and the packaging by replying to your order email, or from Account > Orders > Report a problem. We will send a free replacement or a full refund. You do not need to return a damaged item unless we ask you to.

## Missing items

Some orders are sent in more than one parcel. Check your dispatch email to see how many parcels to expect before reporting an item as missing. If an item is still missing after all parcels arrive, report it within 14 days of delivery.

## What happens next

1. We check the packing record for your order.
2. We send the missing item or a replacement within 2 working days.
3. If the item is out of stock, we refund it to your original payment method.`,
  },
  {
    key: 'kb04',
    title: 'Changing or cancelling an order',
    collectionName: 'Orders & delivery',
    tags: ['orders', 'cancellation'],
    body: `## Changing an order

You can change the items, quantity or delivery address of an order within 1 hour of placing it. Go to Account > Orders, choose the order and select Edit order. After 1 hour the order is sent to our warehouse and can no longer be changed.

## Cancelling an order

You can cancel an order at no cost until it is dispatched. Go to Account > Orders, choose the order and select Cancel order. Refunds for cancelled orders are processed within 2 working days.

If the order has already been dispatched, you can refuse the delivery or return it under our returns policy.

## Kettle Club boxes

Changes to an upcoming Kettle Club box are managed from your subscription settings, not from Account > Orders. See our Kettle Club article for the details.`,
  },
  {
    key: 'kb05',
    title: 'Kettle Club: skip, pause or cancel',
    collectionName: 'Billing & subscription',
    tags: ['kettle-club', 'subscription'],
    body: `## How Kettle Club works

Kettle Club is a monthly box of kitchen tools and pantry treats. Your subscription is charged on the 1st of each month and the box is dispatched by the 5th. You can manage everything from Account > Kettle Club.

## Skipping or pausing

1. Go to Account > Kettle Club.
2. Select Skip next box to skip a single month, or select Pause to pause for up to 3 months.
3. Make the change before the 1st of the month to avoid that month's charge.

## Cancelling

You can cancel at any time from Account > Kettle Club > Cancel subscription. Cancelling stops all future charges. If you cancel after the 1st of the month, that month's box is still sent and is not refunded. There are no cancellation fees.`,
  },
  {
    key: 'kb06',
    title: 'Billing, invoices and failed payments',
    collectionName: 'Billing & subscription',
    tags: ['billing', 'invoices', 'payments'],
    verifiedPolicy: true,
    body: `## Payment methods

We accept debit cards, credit cards, UPI and net banking. Kettle Club subscriptions can only be paid by card or UPI.

## Invoices

An invoice is emailed for every order and every Kettle Club charge. You can download past invoices from Account > Invoices. To add a business name or tax number to an invoice, contact us within 30 days of the order.

## Failed payments

If a payment fails, we email you and retry the charge after 3 days. If the second attempt also fails, the Kettle Club box for that month is skipped. You can update your card at any time in Account > Payment methods.

If you were charged twice for the same order, the duplicate charge is usually reversed automatically within 5 working days.`,
  },
  {
    key: 'kb07',
    title: 'Password reset and sign-in problems',
    collectionName: 'Account',
    tags: ['account', 'password', 'sign-in'],
    body: `## Resetting your password

1. Select Sign in, then Forgot password.
2. Enter the email address on your account.
3. Open the reset email and choose a new password.

Reset emails can take up to 10 minutes to arrive. Check your spam folder if you cannot find it. Reset links expire after 1 hour.

## Sign-in problems

After 5 failed sign-in attempts, your account is locked for 30 minutes to protect it. If you no longer have access to the email address on your account, contact support and we will verify your identity before making any change.

## Keeping your account secure

We will never ask for your password by email or chat. If you notice an order you did not place, change your password straight away and contact us.`,
  },
  {
    key: 'kb08',
    title: 'Caring for cast iron and non-stick cookware',
    collectionName: 'Products',
    tags: ['care', 'cast-iron', 'non-stick'],
    body: `## Cast iron

Cast iron pans arrive pre-seasoned and ready to use. Wash with hot water and a soft brush, and avoid soaking. Dry the pan straight away on a low flame, then wipe a thin layer of oil over the surface. If rust spots appear, scrub them off with steel wool and season the pan again.

## Non-stick

Use wooden, silicone or nylon utensils on non-stick pans. Cook on low to medium heat, as high heat shortens the life of the coating. Let the pan cool before washing it by hand with a soft sponge. Our non-stick pans are dishwasher safe, but hand washing keeps the coating in good condition for longer.

## Stainless steel

To remove discolouration, simmer a little water with a spoon of vinegar in the pan, then wash as usual.`,
  },
  {
    key: 'kb09',
    title: 'Warranty',
    collectionName: 'Products',
    tags: ['warranty'],
    verifiedPolicy: true,
    body: `## What is covered

All Kettle & Co. cookware comes with a 2-year warranty against manufacturing faults. Cast iron cookware is covered for 10 years. Electrical items such as kettles and blenders are covered for 1 year.

## What is not covered

- Normal wear and tear, such as scratches or discolouration
- Damage from misuse, overheating or dropping
- Non-stick coating damaged by metal utensils or abrasive cleaners

## Making a claim

1. Go to Account > Orders and choose the order with the item.
2. Select Report a problem, then Warranty claim.
3. Add a description and a photo of the fault.

We reply to warranty claims within 3 working days. If the claim is approved, we repair or replace the item. If the item is no longer sold, we offer a similar item or a refund.`,
  },
  {
    key: 'kb10',
    title: 'Contacting support and response times',
    collectionName: 'Account',
    tags: ['support', 'contact'],
    body: `## How to reach us

You can email us or use the chat widget on any page of our website. Chat is staffed from 9 am to 8 pm, Monday to Saturday. Outside these hours, chat messages are answered by email.

## Response times

We reply to emails within 24 hours on working days. Most chat messages are answered within 5 minutes during opening hours. Urgent issues, such as payment problems or account security, are handled first.

If you have not heard back within 24 hours, reply to your original email rather than starting a new one, so your request keeps its place in the queue.

## Help us help you faster

- Include your order reference, for example KC-10482.
- Send a photo if an item is damaged.
- Reply on the same email thread so we can see the full history.`,
  },
];
