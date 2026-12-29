
const PDFDocument = require("pdfkit");

const currency = (value) =>
  Number(value || 0).toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

const formatDate = (value) => {
  if (!value) return "—";

  const date = new Date(`${String(value).slice(0, 10)}T00:00:00Z`);

  if (Number.isNaN(date.getTime())) return String(value);

  const pad = (part) => String(part).padStart(2, "0");

  return `${pad(date.getUTCDate())}-${pad(
    date.getUTCMonth() + 1
  )}-${date.getUTCFullYear()}`;
};

const formatIstDateTime = (value) => {
  if (!value) return "—";

  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);

  return new Intl.DateTimeFormat("en-IN", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    timeZone: "Asia/Kolkata",
  }).format(date);
};

const buildPayrollSlipPdf = ({
  payroll,
  employee,
  organization,
  departmentName,
  taxDetails,
  details,
}) =>
  new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: "A4",
      layout: "landscape",
      margins: {
        top: 6,
        bottom: 6,
        left: 6,
        right: 6,
      },
      bufferPages: true,
    });

    const chunks = [];

    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    // --------------------------------------------------
    // PAGE CONFIGURATION
    // --------------------------------------------------

    const pageWidth = doc.page.width;
    const pageHeight = doc.page.height;

    const M = 7;
    const contentWidth = pageWidth - M * 2;

    const COLORS = {
      background: "#FFFFFF",
      header: "#FFFFFF",
      headerLight: "#FFFFFF",
      title: "#336298",
      text: "#17324D",
      border: "#111827",
    };

    const FONT = "Courier";
    const BOLD = "Courier-Bold";

    const employeeName = [
      employee?.pr_first_name,
      employee?.pr_last_name,
    ]
      .filter(Boolean)
      .join(" ");

    const earnings = details.filter(
      (item) =>
        String(item.mpd_component_type).toUpperCase() === "EARNING"
    );

    const deductions = details.filter(
      (item) =>
        String(item.mpd_component_type).toUpperCase() === "DEDUCTION"
    );

    // const componentLabel = (item, type) =>
    //   item.mpd_esa_id !== null && item.mpd_esa_id !== undefined
    //     ? `Adjustment (${type}): ${item.mpd_component_name || "Adjustment"}`
    //     : item.mpd_component_name || "—";
        const componentLabel = (item, type) =>
      item.mpd_esa_id !== null && item.mpd_esa_id !== undefined
        ? `${item.mpd_component_name || "Adjustment"}`
        : item.mpd_component_name || "—";

    const maxRows = Math.max(
      earnings.length,
      deductions.length,
      1
    );

    const monthName = new Intl.DateTimeFormat("en-IN", {
      month: "long",
      timeZone: "UTC",
    }).format(
      new Date(
        Date.UTC(
          Number(payroll.mp_year),
          Number(payroll.mp_month) - 1,
          1
        )
      )
    );

    // --------------------------------------------------
    // DRAWING HELPERS
    // --------------------------------------------------

    const line = (x1, y1, x2, y2, width = 0.6) => {
      doc
        .save()
        .lineWidth(width)
        .strokeColor(COLORS.border)
        .moveTo(x1, y1)
        .lineTo(x2, y2)
        .stroke()
        .restore();
    };

    const rectangle = (x, y, width, height, fill = null) => {
      if (fill) {
        doc
          .save()
          .fillColor(fill)
          .rect(x, y, width, height)
          .fill()
          .restore();
      }

      doc
        .save()
        .lineWidth(0.6)
        .strokeColor(COLORS.border)
        .rect(x, y, width, height)
        .stroke()
        .restore();
    };

    const write = (value, x, y, width, options = {}) => {
      doc
        .font(options.bold ? BOLD : FONT)
        .fontSize(options.size || 9)
        .fillColor(options.color || COLORS.text)
        .text(String(value ?? "—"), x, y, {
          width,
          height: options.height || 14,
          align: options.align || "left",
          ellipsis: true,
          lineBreak: false,
        });
    };

    const info = (label, value, x, y, width) => {
      write(label, x, y, 75, { size: 9 });
      write(":", x + 76, y, 8);

      write(value || "—", x + 88, y, width - 92, {
        size: 9,
        bold: true,
      });
    };

    // --------------------------------------------------
    // WHITE BACKGROUND
    // --------------------------------------------------

    doc
      .rect(0, 0, pageWidth, pageHeight)
      .fill(COLORS.background);

    // --------------------------------------------------
    // TITLE
    // --------------------------------------------------
    const headerHeight = 27;

    doc
      .rect(M, 0, contentWidth, headerHeight)
      .fillAndStroke(COLORS.header, COLORS.header);

    write(
      "iDiligence Solution Pvt Ltd.",
      M + 13,
      5,
      contentWidth - 25,
      {
        bold: true,
        size: 25,
        color: COLORS.title,
        align: "center",
      }
    );

    // --------------------------------------------------
    // EMPLOYEE INFORMATION
    // --------------------------------------------------

    const infoTop = 71;
    const infoHeight = 64;

    rectangle(M, infoTop, contentWidth, infoHeight);

    const col1 = contentWidth * 0.315;
    const col2 = contentWidth * 0.34;
    const col3 = contentWidth - col1 - col2;

    const x1 = M;
    const x2 = M + col1;
    const x3 = x2 + col2;

    line(x2, infoTop, x2, infoTop + infoHeight);
    line(x3, infoTop, x3, infoTop + infoHeight);

    const rowY = infoTop + 12;
    const rowGap = 15;

    // First column

    info("Name", employeeName, x1 + 4, rowY, col1 - 8);

    info(
      "Emp.Id",
      organization?.or_emp_id,
      x1 + 4,
      rowY + rowGap,
      col1 - 8
    );

    info(
      "Pay period",
      `${formatDate(payroll.mp_from_date)} - ${formatDate(
        payroll.mp_to_date
      )}`,
      x1 + 4,
      rowY + rowGap * 2,
      col1 - 8
    );

    // Second column

    info(
      "D.O.J",
      formatDate(organization?.or_joining_date),
      x2 + 5,
      rowY,
      col2 - 10
    );

    info(
      "Department",
      departmentName || organization?.or_department_id,
      x2 + 5,
      rowY + rowGap,
      col2 - 10
    );

    info(
      "Pay Days",
      payroll.mp_paid_days,
      x2 + 5,
      rowY + rowGap * 2,
      col2 - 10
    );

    // Third column

    info(
      "Pan No.",
      taxDetails?.etd_pan_number,
      x3 + 5,
      rowY,
      col3 - 10
    );

    info(
      "PF A/C No",
      taxDetails?.etd_uan_number,
      x3 + 5,
      rowY + rowGap,
      col3 - 10
    );

    info(
      "Designation",
      organization?.or_designation ||
      employee?.pr_designation ||
      "—",
      x3 + 5,
      rowY + rowGap * 2,
      col3 - 10
    );

    // --------------------------------------------------
    // TRANSFER SUMMARY
    // Adjustment lines are already included in earnings and deductions.
    // --------------------------------------------------

    const transferTop = infoTop + infoHeight;

    const transferHeaderHeight = 28;
    const transferRowHeight = 28;

    rectangle(
      M,
      transferTop,
      contentWidth,
      transferHeaderHeight + transferRowHeight
    );

    const transferColumns = [
      { label: "Payroll Release Date", value: formatIstDateTime(payroll.mp_updated_at), width: 0.18 },
      { label: "Account No.", value: payroll.mp_account_number || "—", width: 0.18 },
      { label: "Amount", value: currency(payroll.mp_net_salary), width: 0.14 },
      { label: "=", value: "=", width: 0.04, symbol: true },
      { label: "Earnings (incl. adj.)", value: currency(payroll.mp_total_earnings), width: 0.19 },
      { label: "-", value: "-", width: 0.04, symbol: true },
      { label: "Deductions (incl. adj.)", value: currency(payroll.mp_total_deductions), width: 0.23 },
    ];

    let transferX = M;

    transferColumns.forEach((column) => {
      const width = contentWidth * column.width;

      write(
        column.label,
        transferX + 3,
        transferTop + 9,
        width - 6,
        {
          size: column.symbol ? 13 : 8,
          bold: column.symbol,
          align: column.symbol ? "center" : "left",
          color: column.symbol ? COLORS.title : COLORS.text,
        }
      );

      transferX += width;
    });

    line(
      M,
      transferTop + transferHeaderHeight,
      M + contentWidth,
      transferTop + transferHeaderHeight
    );

    transferX = M;

    transferColumns.forEach((column) => {
      const width = contentWidth * column.width;

      write(
        column.value,
        transferX + 3,
        transferTop + 37,
        width - 6,
        {
          size: column.symbol ? 14 : 8,
          bold: column.symbol,
          align: column.symbol ? "center" : "left",
          color: column.symbol ? COLORS.title : COLORS.text,
        }
      );

      transferX += width;
    });

    // --------------------------------------------------
    // EARNINGS AND DEDUCTIONS TABLE
    // Removed PPF/PF/Other income/Exemptions/Rebates
    // --------------------------------------------------

    const tableTop = transferTop + 95;

    const tableGap = 8;
    const leftWidth = (contentWidth - tableGap) / 2;

    const earningX = M;
    const deductionX = M + leftWidth + tableGap;

    const earningWidth = leftWidth;
    const deductionWidth = leftWidth;

    const headingHeight = 30;

    // Reduced table height from 240 to 175
    const bodyHeight = 175;

    const totalHeight = 30;

    const bodyTop = tableTop + headingHeight;
    const totalTop = bodyTop + bodyHeight;

    // --------------------------------------------------
    // TABLE HEADERS
    // --------------------------------------------------

    rectangle(
      earningX,
      tableTop,
      earningWidth,
      headingHeight
    );

    write(
      "Earnings",
      earningX + 10,
      tableTop + 10,
      earningWidth - 20,
      {
        size: 10,
        bold: true,
        color: COLORS.title,
      }
    );

    rectangle(
      deductionX,
      tableTop,
      deductionWidth,
      headingHeight
    );

    write(
      "Deductions",
      deductionX + 10,
      tableTop + 10,
      deductionWidth - 20,
      {
        size: 10,
        bold: true,
        color: COLORS.title,
      }
    );

    // --------------------------------------------------
    // TABLE BODY
    // --------------------------------------------------

    rectangle(
      earningX,
      bodyTop,
      earningWidth,
      bodyHeight
    );

    rectangle(
      deductionX,
      bodyTop,
      deductionWidth,
      bodyHeight
    );

    // Internal amount columns

    const earningAmountWidth = earningWidth * 0.30;
    const earningNameWidth = earningWidth - earningAmountWidth;

    const deductionAmountWidth = deductionWidth * 0.30;
    const deductionNameWidth = deductionWidth - deductionAmountWidth;

    line(
      earningX + earningNameWidth,
      bodyTop,
      earningX + earningNameWidth,
      bodyTop + bodyHeight
    );

    line(
      deductionX + deductionNameWidth,
      bodyTop,
      deductionX + deductionNameWidth,
      bodyTop + bodyHeight
    );

    // Dynamic rows

    const rowHeight = Math.min(
      16,
      Math.max(10, (bodyHeight - 16) / maxRows)
    );

    for (let index = 0; index < maxRows; index++) {
      const currentY = bodyTop + 10 + index * rowHeight;

      const earning = earnings[index];
      const deduction = deductions[index];

      // Earnings

      if (earning) {
        write(
          componentLabel(earning, "Earning"),
          earningX + 6,
          currentY,
          earningNameWidth - 12,
          { size: 9, bold: true }
        );

        write(
          currency(earning.mpd_final_amount),
          earningX + earningNameWidth + 4,
          currentY,
          earningAmountWidth - 10,
          {
            size: 9,
            bold: true,
            align: "right",
          }
        );
      }

      // Deductions

      if (deduction) {
        write(
          componentLabel(deduction, "Deduction"),
          deductionX + 6,
          currentY,
          deductionNameWidth - 12,
          { size: 9, bold: true }
        );

        write(
          currency(deduction.mpd_final_amount),
          deductionX + deductionNameWidth + 4,
          currentY,
          deductionAmountWidth - 10,
          {
            size: 9,
            bold: true,
            align: "right",
          }
        );
      }
    }

    // --------------------------------------------------
    // TOTAL ROWS
    // --------------------------------------------------

    rectangle(
      earningX,
      totalTop,
      earningWidth,
      totalHeight
    );

    rectangle(
      deductionX,
      totalTop,
      deductionWidth,
      totalHeight
    );

    write(
      "Total",
      earningX + 6,
      totalTop + 10,
      earningNameWidth - 12,
      {
        size: 9,
        bold: true,
        color: COLORS.title,
      }
    );

    write(
      currency(payroll.mp_total_earnings),
      earningX + earningNameWidth + 4,
      totalTop + 10,
      earningAmountWidth - 10,
      {
        size: 8,
        bold: true,
        align: "right",
      }
    );

    write(
      "Total",
      deductionX + 6,
      totalTop + 10,
      deductionNameWidth - 12,
      {
        size: 9,
        bold: true,
        color: COLORS.title,
      }
    );

    write(
      currency(payroll.mp_total_deductions),
      deductionX + deductionNameWidth + 4,
      totalTop + 10,
      deductionAmountWidth - 10,
      {
        size: 8,
        bold: true,
        align: "right",
      }
    );

    // --------------------------------------------------
    // TAKE HOME PAY
    // Fixed width and right alignment
    // --------------------------------------------------

    const takeHomeTop = totalTop + totalHeight + 25;

    // Start at 33% and use all remaining available width.
    const takeHomeX = M + contentWidth * 0.33;
    const takeHomeWidth = M + contentWidth - takeHomeX;

    const takeHomeHeight = 32;

    rectangle(
      takeHomeX,
      takeHomeTop,
      takeHomeWidth,
      takeHomeHeight
    );

    write(
      "Take Home Pay",
      takeHomeX + 8,
      takeHomeTop + 10,
      takeHomeWidth * 0.45,
      {
        size: 10,
        bold: true,
        color: COLORS.title,
      }
    );

    // Amount gets sufficient width and stays inside border.
    write(
      `INR ${currency(payroll.mp_net_salary)}`,
      takeHomeX + takeHomeWidth * 0.45,
      takeHomeTop + 9,
      takeHomeWidth * 0.52 - 8,
      {
        size: 11,
        bold: true,
        align: "right",
        color: COLORS.title,
      }
    );

    // --------------------------------------------------
    // FOOTER
    // --------------------------------------------------

    write(
      `${monthName} ${payroll.mp_year}`,
      M + 5,
      pageHeight - 19,
      200,
      {
        size: 7,
      }
    );

    doc.end();
  });

module.exports = buildPayrollSlipPdf;
