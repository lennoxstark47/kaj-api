# Stock and Delivery System

**Requirements document, version 0.4 (draft for review)**

Client: Tolland & Marsh Building Supplies Ltd
Prepared by: Ines Calloway, Brackwater Consulting
Date: 14 December 2026

## 1. Introduction

Tolland & Marsh is a family-owned wholesaler of building materials. It sells bricks, blocks, timber, cement, plaster, insulation and roofing products to small builders and to a few larger contractors in and around Wexcombe. The company was founded in 1978 by the father of the present managing director, Ruth Tolland. It employs 34 people at two depots: Wexcombe, which is also the head office, and Northgate, which opened in 2016.

This document describes what the company needs from a new stock and delivery system. It is based on four workshops held in October and November 2026, two mornings spent in the yard at Wexcombe, and a day on the road with Colm Rafferty, the longest-serving driver. It is written for the directors, for the people who will use the system, and for the software suppliers who will be asked to quote for it.

In section 4, "shall" and "must" mark a firm requirement and "should" marks a preference. Comments on this draft should reach Ines Calloway within ten working days of the date above.

## 2. Current situation

Stock is kept in a spreadsheet that was started in 2009. It has one sheet for each product group and is updated at the end of the day from handwritten notes, so the figures are at best several hours old. Only one person can have it open at a time. Northgate has its own copy, and the two are compared by telephone on Friday afternoons.

Orders are taken on paper pads with carbon copies. The white copy goes to the office, the yellow copy goes to the yard and the pink copy stays with the salesperson. To promise stock to a customer, a salesperson must first ring the yard and wait for somebody to walk to the bay and look. Goods that have been sold but not yet collected must be marked with a red tag, and the tags fall off in wet weather.

Deliveries are planned on a whiteboard. The company runs five lorries, and on a normal day each of them makes between six and ten drops. The drivers receive a bundle of paper notes in the morning and hand back what they still have in the evening. Notes get lost. In the year to September 2026 the office wrote off £41,000 in invoices that customers disputed and for which no delivery note could be found.

The office types every invoice into Ledgerline, the accounts package. This takes one person roughly three hours a day, and an invoice goes out nine days after the delivery on average.

None of this is the fault of the people doing the work. The methods were sound for a single yard with two lorries, and the company has outgrown them.

## 3. Goals

The directors have agreed three goals for the project:

- **Stock figures that people trust.** When the yard is counted, the books should be no more than 2 per cent out, against almost 9 per cent in January 2026.
- **Fewer wasted journeys.** Failed deliveries should halve within six months of the start.
- **Faster invoicing.** The average time from delivery to invoice should drop from nine days to two.

The first version is to be in daily use at both depots by Monday 6 September 2027, before the autumn roofing season begins. Ruth Tolland has said that the project will be judged by these goals and not by the number of features.

## 4. Requirements

The requirements are grouped by area of work. The order of the sections does not express a priority.

### 4.1 Stock and locations

1. The system shall hold one record for each product, with its code, description, supplier, weight and units of sale.
2. Stock shall be recorded by depot and by bay, so that anyone can see where a product is as well as how much of it there is.
3. The system shall convert between the units in which a product is bought and sold, for example from a pallet of blocks to a single block.
4. Stock that is transferred between the two depots shall be shown as in transit until the receiving depot has booked it in.
5. When a product falls below its reorder level, the system shall alert the buyer by email.
6. Every manual correction to a stock figure shall record who made it, when, and the reason.

The company carries about 3,800 products, of which roughly 600 make up most of the turnover. The rest are bought in small quantities and may sit in the yard for months.

### 4.2 Goods in

Most stock errors begin at the gate. Suppliers send an order in two or three parts, the paperwork does not always match what is on the lorry, and in the busy hour before eight o'clock the checking tends to be skipped. Wexcombe receives around 45 supplier deliveries a week and Northgate around 20.

Warehouse staff must be able to book in a supplier's delivery against its purchase order, including when only part of the order has arrived. Cement, plaster and adhesives lose their strength with age, so for these products the batch number and the use-by date are captured at goods in as well. Damaged goods go into quarantine, where they still count as the company's property but cannot be sold or picked.

### 4.3 Orders and reservations

The sales team takes around 120 orders a day, about two thirds of them by telephone and the rest at the trade counter. Anneke Voss, who leads the team, described the counter at seven in the morning as "a rugby scrum with invoices".

1. Sales staff shall be able to enter an order, for collection or for delivery, while the customer is on the telephone or at the counter.
2. The order screen shall show the free stock at each depot, not only the physical stock.
3. Stock reserved for a quotation shall be released automatically after 48 hours if the customer has not confirmed.
4. The system shall apply the prices agreed with the customer and fall back on the standard price where nothing has been agreed.
5. The salesperson shall see the customer's credit limit and current balance, and an order that goes over the limit shall wait for approval by the office.

About 400 customers have an account. The others pay when they order, and the counter already has a card terminal for that.

### 4.4 Picking and loading

Notes from the workshop of 4 November, agreed with the warehouse team:

- Pick list for each order, sorted by bay
- Barcode scan of every item picked, with a warning if it is the wrong product
- Load sheet for each lorry, last drop loaded first

A picker at Wexcombe walks about eleven kilometres on a busy day. Much of that is going back for something that was missed the first time, or looking for a product that was put down in the nearest empty space.

### 4.5 Deliveries

The office plans the next day's runs in the afternoon, once the last orders are in. For this the planner needs a day view in which orders can be assigned to a lorry and a driver and put in the order of the drops. Changes early in the morning are common, mostly because a site has rung to say that the crane or the forklift is not there.

Drivers see the run for the day on a phone, with the address, the contact person and the goods for each drop. Much of the area has poor mobile coverage, so the driver app must keep working without a signal and send its updates when the connection returns. The customer's signature is required for every delivery and is captured on the driver's phone before the goods are left.

Customers ring the office about thirty times a day to ask where their order is. A text message when the driver sets off for their address would answer most of these calls.

### 4.6 Purchasing and invoicing

The table below was drawn up with Priti Lal, the office manager. The last column shows the weight that the office gives to each line.

| Ref | What is needed | Used by | Priority |
|-----|----------------|---------|----------|
| F1 | Purchase orders sent to the supplier by email as a PDF | Buyer | Must |
| F2 | Invoice created from the quantities delivered, not the quantities ordered | Office | Must |
| F3 | Credit note for returned or damaged goods, linked to the original invoice | Office | Must |
| F4 | Nightly export of invoices and credit notes to Ledgerline | Office | Must |

Ledgerline was renewed last year for three years, and the company's accountant is used to it.

### 4.7 Reports

The directors look at the figures once a month. The office now puts them together by hand, which takes most of a day. Three reports are wanted:

- Stock value per depot at month end
- Products with no sales in the past 90 days
- Failed deliveries by week, with the reason

### 4.8 Access and operation

With one shared login on the counter computer, nobody can say today who changed a figure, and that has to end. Cost prices and margins must be visible only to the directors, the buyer and the office. Both depots open at half past six, and an hour without the system in the morning would mean lorries standing in the yard. It must therefore be possible to restore the system from the previous night's backup within four working hours.

## 5. Assumptions

- Tolland & Marsh will buy the handheld scanners and a phone for each driver.
- The supplier of Ledgerline must confirm the import format before work on the export can start.
- The company will clean up its product list, including duplicates and discontinued items, before handing it over.
- Each depot must release one experienced person for about two days a week during testing.
- Wireless coverage in the Northgate yard, which is weak behind the timber shed, will be improved by the company's own network supplier.

## 6. Out of scope

Two wishes came up in nearly every workshop. They have been left out on purpose, to keep the date realistic.

- Online ordering by customers is not part of this project. The directors want to see reliable stock figures for a full year before they discuss it again.
- Automatic route planning, in which the system works out the best order of the drops, is left for a later phase.

## 7. Terms

- **Bay**: a numbered storage place, indoors or in the yard.
- **Drop**: one stop on a lorry's run.
- **Free stock**: physical stock less anything that is reserved or in quarantine.
- **Goods in**: the receipt and checking of a supplier's delivery.
- **Quarantine**: the area for damaged goods that are waiting for a decision.
- **Reorder level**: the quantity at which a product should be ordered again.
- **Run**: all the drops that one lorry makes in a day.

## 8. Contacts

| Name | Role | Contact |
|------|------|---------|
| Ruth Tolland | Managing director, project sponsor | ruth.tolland@tollandmarsh.example |
| Priti Lal | Office manager | priti.lal@tollandmarsh.example |
| Gary Pellow | Warehouse manager, both depots | gary.pellow@tollandmarsh.example |
| Anneke Voss | Head of sales | anneke.voss@tollandmarsh.example |
| Marcus Thale | Buyer | marcus.thale@tollandmarsh.example |
| Ines Calloway | Business analyst, Brackwater Consulting | ines@brackwater.example |

Questions about this document go to Ines Calloway. Ruth Tolland must approve the final version before it goes out to suppliers.
