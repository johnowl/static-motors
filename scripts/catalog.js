// Reference data for the synthetic generator: real makes/models with plausible
// ranges. Prices are rough "new car" list prices in EUR for the base engine.
//
// Model row: name | bodies | fuels | basePrice | hpMin | hpMax | yearFrom | yearTo | weight
//   bodies: s sedan, h hatchback, e estate, u suv, c coupe, v convertible, n van, k pickup
//   fuels:  p petrol, d diesel, h hybrid, ph plug-in hybrid, e electric, l LPG, c CNG

export const BODY = {
  s: "sedan",
  h: "hatchback",
  e: "estate",
  u: "suv",
  c: "coupe",
  v: "convertible",
  n: "van",
  k: "pickup",
};

export const FUEL = {
  p: "petrol",
  d: "diesel",
  h: "hybrid",
  ph: "plugin_hybrid",
  e: "electric",
  l: "lpg",
  c: "cng",
};

const VW_TAGS = { p: "TSI", d: "TDI", h: "eTSI", ph: "eHybrid", c: "TGI" };

export const MAKES = [
  {
    name: "Volkswagen", origin: "DE", weight: 14, tier: "mainstream", drive: "f", tags: VW_TAGS,
    trims: ["Trendline", "Comfortline", "Life", "Style", "Highline", "R-Line"],
    models: `Polo|h|p,d|22000|80|207|2005|2026|9
Golf|h,e|p,d,h,ph|32000|90|333|2005|2026|14
Passat|e,s|p,d,ph|42000|120|280|2005|2026|8
Tiguan|u|p,d,ph|42000|130|320|2007|2026|9
T-Roc|u,v|p,d|32000|110|300|2017|2026|7
T-Cross|u|p|26000|95|150|2019|2026|5
Touran|n|p,d|34000|110|190|2005|2026|4
Touareg|u|d,p,ph|75000|230|460|2005|2026|2
Arteon|s,e|p,d,ph|52000|150|320|2017|2025|2
up!|h|p,e|15000|60|115|2011|2023|4
ID.3|h|e|39000|150|326|2020|2026|4
ID.4|u|e|46000|170|340|2021|2026|4
ID. Buzz|n|e|62000|204|340|2022|2026|1
Caddy|n|d,p,c|30000|75|150|2005|2026|3
Transporter|n|d|45000|90|204|2005|2026|3
Amarok|k|d|48000|140|258|2010|2026|1`,
  },
  {
    name: "BMW", origin: "DE", weight: 9, tier: "premium", drive: "r", tags: { p: "i", d: "d", ph: "e" },
    trims: ["Advantage", "Sport Line", "Luxury Line", "M Sport"],
    models: `1 Series|h|p,d|32000|109|306|2005|2026|6
2 Series|c,v,n|p,d|38000|136|374|2014|2026|3
3 Series|s,e|p,d,ph|46000|150|374|2005|2026|9
4 Series|c,v|p,d|52000|184|510|2013|2026|3
5 Series|s,e|p,d,ph,e|60000|170|625|2005|2026|6
7 Series|s|p,d,ph,e|110000|286|660|2005|2026|1
X1|u|p,d,ph,e|42000|136|313|2009|2026|6
X3|u|p,d,ph,e|55000|184|510|2005|2026|6
X5|u|d,p,ph|80000|231|625|2005|2026|3
i4|s|e|58000|286|544|2021|2026|2
iX|u|e|85000|326|619|2021|2026|1
Z4|v|p|50000|197|340|2005|2026|1`,
  },
  {
    name: "Mercedes-Benz", origin: "DE", weight: 10, tier: "premium", drive: "r", tags: { d: "d", ph: "e" },
    trims: ["Style", "Progressive", "Avantgarde", "AMG Line", "Exclusive"],
    models: `A-Class|h,s|p,d,ph|36000|109|421|2005|2026|7
B-Class|n|p,d,ph|38000|109|224|2005|2026|3
C-Class|s,e,c,v|p,d,ph|50000|156|510|2005|2026|9
E-Class|s,e,c,v|d,p,ph|65000|170|612|2005|2026|6
S-Class|s|p,d,ph|120000|286|630|2005|2026|1
CLA|c,e|p,d,ph|42000|136|421|2013|2026|3
GLA|u|p,d,ph|42000|136|421|2014|2026|4
GLC|u,c|d,p,ph|60000|197|510|2015|2026|5
GLE|u|d,p,ph|85000|245|612|2011|2026|2
EQA|u|e|50000|190|292|2021|2026|1
EQE|s,u|e|80000|292|687|2022|2026|1
Vito|n|d|45000|102|237|2005|2026|2
Sprinter|n|d|50000|114|190|2005|2026|2`,
  },
  {
    name: "Audi", origin: "DE", weight: 9, tier: "premium", drive: "f", tags: { p: "TFSI", d: "TDI", ph: "TFSI e" },
    trims: ["Basis", "Advanced", "design", "S line"],
    models: `A1|h|p|26000|95|207|2010|2026|4
A3|h,s|p,d,ph|36000|110|400|2005|2026|8
A4|e,s|d,p|46000|136|450|2005|2026|8
A5|c,v,s|p,d|52000|150|450|2007|2026|4
A6|e,s|d,p,ph|62000|204|600|2005|2026|5
A8|s|p,d,ph|105000|286|571|2005|2026|1
Q2|u|p,d|32000|110|300|2016|2026|3
Q3|u|p,d,ph|42000|150|400|2011|2026|5
Q5|u|d,p,ph|58000|204|367|2008|2026|5
Q7|u|d,p,ph|82000|231|507|2006|2026|2
Q4 e-tron|u|e|52000|170|340|2021|2026|2
e-tron GT|s|e|105000|476|646|2021|2026|1
TT|c,v|p|48000|197|400|2006|2023|1`,
  },
  {
    name: "Opel", origin: "DE", weight: 6, tier: "mainstream", drive: "f", tags: { d: "CDTI", ph: "Hybrid" },
    trims: ["Selection", "Edition", "Elegance", "GS Line", "Ultimate"],
    models: `Corsa|h|p,d,e|22000|75|136|2005|2026|8
Astra|h,e|p,d,ph,e|30000|110|225|2005|2026|7
Insignia|s,e|d,p|38000|140|260|2008|2022|3
Mokka|u|p,e|28000|100|156|2012|2026|4
Crossland|u|p,d|25000|83|130|2017|2024|3
Grandland|u|p,d,ph|34000|130|300|2017|2026|3
Zafira|n|p,d|32000|115|200|2005|2019|2
Combo|n|d,p,e|27000|100|136|2005|2026|2
Vivaro|n|d,e|38000|102|177|2005|2026|1`,
  },
  {
    name: "Ford", origin: "US", weight: 7, tier: "mainstream", drive: "f",
    tags: { p: "EcoBoost", d: "TDCi", h: "Hybrid", ph: "PHEV" },
    trims: ["Trend", "Titanium", "ST-Line", "Active", "Vignale"],
    models: `Fiesta|h|p,d|20000|70|200|2005|2023|7
Focus|h,e|p,d|28000|85|280|2005|2025|7
Mondeo|s,e|d,p,h|36000|120|240|2005|2022|3
Kuga|u|p,d,ph,h|36000|120|225|2008|2026|5
Puma|u|p|28000|125|200|2019|2026|4
Mustang|c,v|p|55000|290|450|2015|2026|1
Mustang Mach-E|u|e|55000|269|487|2021|2026|1
Transit|n|d|40000|100|185|2005|2026|3
Ranger|k|d|42000|130|292|2005|2026|1
S-Max|n|d,p,h|40000|150|240|2006|2023|1`,
  },
  {
    name: "Renault", origin: "FR", weight: 7, tier: "mainstream", drive: "f",
    tags: { p: "TCe", d: "dCi", h: "E-Tech", ph: "E-Tech Plug-in" },
    trims: ["Life", "Zen", "Intens", "Techno", "Iconic"],
    models: `Clio|h,e|p,d,h|21000|65|145|2005|2026|8
Megane|h,e,s|p,d,ph|28000|100|300|2005|2024|5
Megane E-Tech|u|e|42000|130|220|2022|2026|1
Captur|u|p,d,ph|26000|90|160|2013|2026|5
Kadjar|u|p,d|30000|110|160|2015|2022|3
Austral|u|h,p|38000|140|200|2022|2026|2
Scenic|n|p,d|30000|110|160|2005|2022|3
Twingo|h|p,e|15000|65|110|2005|2024|3
Zoe|h|e|32000|88|135|2013|2024|3
Kangoo|n|d,p,e|26000|75|115|2005|2026|2
Trafic|n|d|38000|110|170|2005|2026|1`,
  },
  {
    name: "Peugeot", origin: "FR", weight: 6, tier: "mainstream", drive: "f",
    tags: { p: "PureTech", d: "BlueHDi", ph: "Hybrid" },
    trims: ["Active", "Allure", "GT Line", "GT"],
    models: `208|h|p,d,e|22000|75|136|2012|2026|8
308|h,e|p,d,ph|30000|110|225|2007|2026|6
508|s,e|d,p,ph|42000|130|360|2011|2026|2
2008|u|p,d,e|27000|100|155|2013|2026|5
3008|u|p,d,ph|36000|130|300|2009|2026|5
5008|u|p,d|40000|130|180|2009|2026|3
107|h|p|12000|68|72|2005|2014|2
Partner|n|d,p,e|26000|75|130|2005|2026|2`,
  },
  {
    name: "Citroën", origin: "FR", weight: 4, tier: "mainstream", drive: "f", tags: { p: "PureTech", d: "BlueHDi" },
    trims: ["Feel", "Shine", "C-Series", "Max"],
    models: `C3|h|p,d|19000|68|110|2005|2026|6
C4|h|p,d,e|27000|100|155|2005|2026|4
C5 Aircross|u|p,d,ph|35000|130|225|2018|2026|3
Berlingo|n|d,p,e|26000|75|130|2005|2026|3
C1|h|p|12000|68|72|2005|2022|3`,
  },
  {
    name: "Fiat", origin: "IT", weight: 5, tier: "budget", drive: "f",
    tags: { d: "MultiJet", h: "Hybrid", l: "GPL", c: "Natural Power" },
    trims: ["Pop", "Lounge", "Cross", "Sport", "Dolcevita"],
    models: `500|h,v|p,h,e|17000|69|118|2007|2026|8
Panda|h|p,h,l,c|14000|60|85|2005|2026|7
Tipo|h,s,e|p,d|22000|95|130|2015|2026|4
500X|u|p,d|26000|110|150|2014|2024|3
Punto|h|p,d,l|15000|65|135|2005|2018|4
Ducato|n|d|42000|115|180|2005|2026|2
Doblo|n|d,p,c|24000|95|120|2005|2026|1`,
  },
  {
    name: "Alfa Romeo", origin: "IT", weight: 1.5, tier: "premium", drive: "f", tags: { d: "JTDM" },
    trims: ["Super", "Sprint", "Ti", "Veloce"],
    models: `Giulia|s|p,d|48000|160|510|2016|2026|4
Stelvio|u|d,p|55000|190|510|2017|2026|3
Giulietta|h|p,d|28000|105|240|2010|2020|3
Tonale|u|h,ph|40000|130|280|2022|2026|2`,
  },
  {
    name: "Ferrari", origin: "IT", weight: 0.15, tier: "sports", drive: "r", tags: {}, trims: [""],
    models: `488 GTB|c,v|p|230000|670|720|2015|2019|1
F8 Tributo|c,v|p|260000|720|720|2019|2023|1
Roma|c,v|p|220000|620|620|2020|2026|1
296 GTB|c|ph|280000|830|830|2022|2026|1
Portofino|v|p|210000|600|620|2018|2024|1`,
  },
  {
    name: "Lamborghini", origin: "IT", weight: 0.08, tier: "sports", drive: "a", tags: {}, trims: [""],
    models: `Huracán|c,v|p|230000|610|640|2014|2024|1
Urus|u|p|240000|650|666|2018|2026|1`,
  },
  {
    name: "Maserati", origin: "IT", weight: 0.3, tier: "luxury", drive: "r", tags: {}, trims: ["GT", "Modena", "Trofeo"],
    models: `Ghibli|s|p,d|85000|275|580|2013|2024|1
Levante|u|d,p|95000|275|580|2016|2024|1
Grecale|u|p,h|75000|300|530|2022|2026|1`,
  },
  {
    name: "Porsche", origin: "DE", weight: 0.9, tier: "sports", drive: "r", tags: { ph: "E-Hybrid" }, trims: ["", "S", "GTS"],
    models: `911|c,v|p|130000|370|650|2005|2026|3
Cayenne|u|p,d,ph|95000|300|680|2005|2026|3
Macan|u|p,d,e|70000|252|440|2014|2026|3
Panamera|s|p,ph|110000|330|680|2009|2026|1
Taycan|s,e|e|100000|408|761|2019|2026|1
718 Cayman|c|p|65000|300|420|2016|2026|1
718 Boxster|v|p|68000|300|420|2016|2026|1`,
  },
  {
    name: "Toyota", origin: "JP", weight: 6, tier: "mainstream", drive: "f",
    tags: { d: "D-4D", h: "Hybrid", ph: "Plug-in Hybrid" },
    trims: ["Active", "Comfort", "Business", "Team D", "Lounge", "GR Sport"],
    models: `Yaris|h|p,h|20000|70|120|2005|2026|7
Yaris Cross|u|h|28000|116|130|2021|2026|3
Corolla|h,e,s|h,p|30000|116|196|2005|2026|6
C-HR|u|h,p,ph|32000|116|223|2016|2026|4
RAV4|u|h,p,d,ph|40000|150|306|2005|2026|4
Aygo|h|p|14000|68|72|2005|2026|3
Prius|h|h,ph|32000|122|223|2005|2026|1
Land Cruiser|u|d|65000|177|204|2005|2026|1
Hilux|k|d|40000|150|204|2005|2026|1
bZ4X|u|e|48000|204|218|2022|2026|1
Proace|n|d,e|38000|120|177|2016|2026|1`,
  },
  {
    name: "Honda", origin: "JP", weight: 1.5, tier: "mainstream", drive: "f",
    tags: { p: "i-VTEC", d: "i-DTEC", h: "e:HEV" },
    trims: ["Comfort", "Elegance", "Sport", "Executive", "Advance"],
    models: `Civic|h|p,d,h|30000|100|329|2005|2026|3
Jazz|h|p,h|21000|90|122|2005|2026|3
CR-V|u|p,d,h,ph|40000|150|193|2005|2026|3
HR-V|u|p,h|30000|105|131|2015|2026|2
e|h|e|35000|136|154|2020|2024|0.3`,
  },
  {
    name: "Mazda", origin: "JP", weight: 2.5, tier: "mainstream", drive: "f",
    tags: { p: "Skyactiv-G", d: "Skyactiv-D", h: "Hybrid", ph: "PHEV" },
    trims: ["Prime-Line", "Center-Line", "Exclusive-Line", "Homura", "Takumi"],
    models: `Mazda2|h|p,h|19000|75|116|2007|2026|3
Mazda3|h,s|p,d|28000|100|186|2005|2026|4
Mazda6|s,e|p,d|36000|145|194|2005|2024|2
CX-3|u|p,d|25000|120|150|2015|2022|2
CX-30|u|p|30000|122|186|2019|2026|3
CX-5|u|p,d|36000|150|194|2012|2026|4
CX-60|u|ph,d|50000|200|327|2022|2026|1
MX-5|v|p|32000|132|184|2005|2026|1`,
  },
  {
    name: "Nissan", origin: "JP", weight: 3, tier: "mainstream", drive: "f", tags: { p: "DIG-T", d: "dCi", h: "e-Power" },
    trims: ["Visia", "Acenta", "N-Connecta", "Tekna"],
    models: `Micra|h|p,d|17000|71|117|2005|2023|3
Juke|u|p,h|25000|114|143|2010|2026|4
Qashqai|u|p,d,h|32000|115|190|2007|2026|6
X-Trail|u|d,p,h|40000|150|213|2005|2026|2
Leaf|h|e|36000|110|217|2011|2025|2
Navara|k|d|38000|160|190|2005|2022|1
Ariya|u|e|50000|218|394|2022|2026|1`,
  },
  {
    name: "Mitsubishi", origin: "JP", weight: 1, tier: "budget", drive: "f", tags: { d: "DI-D", ph: "PHEV", h: "Hybrid" },
    trims: ["Basis", "Plus", "Intro", "Top"],
    models: `Space Star|h|p|14000|71|80|2013|2026|2
ASX|u|p,d,h|25000|117|150|2010|2026|2
Outlander|u|p,ph|40000|150|306|2005|2026|2
L200|k|d|35000|150|181|2005|2024|1`,
  },
  {
    name: "Suzuki", origin: "JP", weight: 1.5, tier: "budget", drive: "f", tags: { h: "Hybrid" },
    trims: ["Club", "Comfort", "Comfort+"],
    models: `Swift|h|p,h|18000|83|129|2005|2026|4
Vitara|u|p,h|26000|112|140|2015|2026|3
Ignis|h|p,h|16000|83|90|2016|2026|2
S-Cross|u|p,h|28000|112|140|2013|2026|2
Jimny|u|p|22000|102|102|2018|2026|1`,
  },
  {
    name: "Subaru", origin: "JP", weight: 0.4, tier: "mainstream", drive: "a", tags: { h: "e-Boxer" },
    trims: ["Trend", "Comfort", "Platinum"],
    models: `Forester|u|p,h|38000|150|240|2005|2026|2
Outback|e|p|42000|169|175|2005|2026|2
XV|u|p,h|30000|114|150|2012|2023|1`,
  },
  {
    name: "Lexus", origin: "JP", weight: 0.5, tier: "premium", drive: "f", tags: { h: "h", ph: "h+" },
    trims: ["Business", "Executive", "F Sport", "Luxury"],
    models: `NX|u|h,ph|55000|197|309|2014|2026|2
UX|u|h,e|40000|184|204|2018|2026|2
RX|u|h,ph|75000|250|371|2005|2026|1
IS|s|h|45000|223|223|2013|2023|1`,
  },
  {
    name: "Hyundai", origin: "KR", weight: 5, tier: "mainstream", drive: "f",
    tags: { p: "T-GDI", d: "CRDi", h: "Hybrid", ph: "Plug-in Hybrid" },
    trims: ["Select", "Trend", "Prime", "N Line"],
    models: `i10|h|p|15000|67|100|2008|2026|4
i20|h|p|20000|84|204|2008|2026|4
i30|h,e|p,d|26000|100|280|2007|2026|5
Tucson|u|p,d,h,ph|36000|130|265|2005|2026|5
Kona|u|p,h,e|30000|120|218|2017|2026|4
Ioniq|h|h,ph,e|33000|120|141|2016|2022|2
Ioniq 5|u|e|48000|170|609|2021|2026|2
Santa Fe|u|d,h,ph|50000|200|265|2005|2026|1`,
  },
  {
    name: "Kia", origin: "KR", weight: 5, tier: "mainstream", drive: "f",
    tags: { p: "T-GDI", d: "CRDi", h: "Hybrid", ph: "Plug-in Hybrid" },
    trims: ["Vision", "Spirit", "GT-Line", "Platinum"],
    models: `Picanto|h|p|14000|67|100|2005|2026|4
Rio|h|p|18000|84|120|2005|2023|3
Ceed|h,e|p,d,ph|26000|100|204|2007|2026|5
Sportage|u|p,d,h,ph|36000|136|265|2005|2026|6
Niro|u|h,ph,e|34000|141|204|2016|2026|4
Sorento|u|d,h,ph|50000|200|265|2005|2026|1
EV6|u|e|50000|170|585|2021|2026|2
Stonic|u|p|22000|100|120|2017|2026|2`,
  },
  {
    name: "Škoda", origin: "CZ", weight: 7, tier: "mainstream", drive: "f",
    tags: { p: "TSI", d: "TDI", ph: "iV", c: "G-TEC" },
    trims: ["Active", "Ambition", "Style", "Sportline", "L&K"],
    models: `Fabia|h,e|p,d|20000|65|150|2005|2026|6
Octavia|e,h|p,d,ph,c|32000|110|245|2005|2026|10
Superb|e,s|d,p,ph|42000|150|280|2005|2026|4
Kodiaq|u|p,d|42000|150|245|2016|2026|4
Karoq|u|p,d|34000|110|190|2017|2026|4
Kamiq|u|p|26000|95|150|2019|2026|3
Enyaq|u|e|48000|150|340|2021|2026|3
Scala|h|p|24000|95|150|2019|2026|2
Citigo|h|p,e|13000|60|83|2012|2020|2`,
  },
  {
    name: "SEAT", origin: "ES", weight: 4, tier: "mainstream", drive: "f", tags: VW_TAGS,
    trims: ["Reference", "Style", "Xcellence", "FR"],
    models: `Ibiza|h|p,d|19000|80|150|2005|2026|5
Leon|h,e|p,d,ph,c|28000|110|300|2005|2026|6
Arona|u|p|24000|95|150|2017|2026|3
Ateca|u|p,d|32000|115|190|2016|2026|3
Tarraco|u|p,d,ph|42000|150|245|2018|2026|1`,
  },
  {
    name: "Cupra", origin: "ES", weight: 1, tier: "premium", drive: "f", tags: VW_TAGS, trims: ["", "VZ"],
    models: `Formentor|u|p,ph|42000|150|390|2020|2026|2
Born|h|e|40000|204|326|2021|2026|1
Leon|h,e|p,ph|38000|245|300|2020|2026|1`,
  },
  {
    name: "Dacia", origin: "RO", weight: 4, tier: "budget", drive: "f", tags: { p: "TCe", d: "dCi", l: "ECO-G", h: "Hybrid" },
    trims: ["Essential", "Expression", "Journey", "Extreme"],
    models: `Sandero|h|p,l|14000|65|110|2008|2026|7
Duster|u|p,d,l,h|20000|90|150|2010|2026|6
Logan|s,e|p,l|13000|75|100|2005|2022|2
Jogger|e|p,l,h|20000|100|140|2022|2026|2
Spring|h|e|17000|45|65|2021|2026|2`,
  },
  {
    name: "Volvo", origin: "SE", weight: 2.5, tier: "premium", drive: "f", tags: { p: "T", d: "D", h: "B", ph: "Recharge" },
    trims: ["Momentum", "Inscription", "R-Design", "Core", "Plus", "Ultimate"],
    models: `XC40|u|p,d,ph,e|42000|129|408|2018|2026|4
XC60|u|d,p,ph|55000|190|455|2008|2026|4
XC90|u|d,p,ph|80000|235|455|2005|2026|2
V60|e|d,p,ph|48000|150|455|2010|2026|2
V40|h|p,d|28000|120|245|2012|2019|2
S90|s|p,d,ph|60000|190|455|2016|2025|1
EX30|u|e|37000|272|428|2024|2026|1`,
  },
  {
    name: "Tesla", origin: "US", weight: 2, tier: "premium", drive: "r", tags: {},
    trims: ["Standard Range", "Long Range", "Performance"],
    models: `Model 3|s|e|45000|283|510|2019|2026|6
Model Y|u|e|50000|299|534|2021|2026|6
Model S|s|e|95000|422|1020|2013|2026|1
Model X|u|e|105000|422|1020|2016|2026|1`,
  },
  {
    name: "MINI", origin: "UK", weight: 2.5, tier: "premium", drive: "f", tags: { d: "D", ph: "SE ALL4" },
    trims: ["Cooper", "Cooper S", "John Cooper Works"],
    models: `Hatch|h|p,d,e|26000|102|231|2005|2026|5
Countryman|u|p,d,ph,e|35000|136|306|2010|2026|3
Clubman|e|p,d|30000|102|306|2007|2024|2
Convertible|v|p|32000|102|231|2005|2026|1`,
  },
  {
    name: "Land Rover", origin: "UK", weight: 1.2, tier: "luxury", drive: "a", tags: { p: "P", d: "D", ph: "PHEV" },
    trims: ["S", "SE", "HSE", "Dynamic", "Autobiography"],
    models: `Range Rover Evoque|u|d,p,ph|50000|150|300|2011|2026|2
Range Rover Sport|u|d,p,ph|95000|249|635|2005|2026|2
Range Rover Velar|u|d,p,ph|70000|204|550|2017|2026|1
Discovery|u|d,p|70000|211|360|2005|2026|1
Defender|u|d,p,ph|70000|200|525|2020|2026|1
Discovery Sport|u|d,p,ph|48000|150|309|2015|2026|1`,
  },
  {
    name: "Jaguar", origin: "UK", weight: 0.5, tier: "luxury", drive: "r", tags: { p: "P", d: "D", ph: "PHEV" },
    trims: ["S", "SE", "R-Dynamic", "HSE"],
    models: `F-Pace|u|d,p,ph|60000|180|550|2016|2025|1
XE|s|d,p|45000|180|300|2015|2024|1
XF|s,e|d,p|52000|163|300|2007|2024|1
I-Pace|u|e|80000|400|400|2018|2025|1
F-Type|c,v|p|75000|300|575|2013|2024|0.5`,
  },
  {
    name: "Jeep", origin: "US", weight: 1, tier: "mainstream", drive: "a", tags: { d: "MultiJet", ph: "4xe" },
    trims: ["Longitude", "Limited", "Trailhawk", "Rubicon"],
    models: `Renegade|u|p,d,ph|28000|120|240|2014|2026|2
Compass|u|p,d,ph|35000|130|240|2017|2026|2
Wrangler|u|p,d,ph|60000|200|380|2005|2026|1
Avenger|u|p,e|26000|100|156|2023|2026|1`,
  },
  {
    name: "smart", origin: "DE", weight: 0.8, tier: "mainstream", drive: "r", tags: {},
    trims: ["pure", "passion", "prime", "Brabus"],
    models: `fortwo|c,v|p,e|18000|60|109|2005|2024|3
forfour|h|p,e|19000|60|109|2014|2021|1
#1|u|e|40000|272|428|2023|2026|1`,
  },
  {
    name: "Polestar", origin: "SE", weight: 0.3, tier: "premium", drive: "r", tags: {},
    trims: ["Standard Range", "Long Range", "Performance"],
    models: `2|s|e|50000|231|476|2020|2026|1`,
  },
  {
    name: "BYD", origin: "CN", weight: 0.3, tier: "mainstream", drive: "f", tags: {},
    trims: ["Active", "Boost", "Comfort", "Design"],
    models: `Atto 3|u|e|38000|204|204|2023|2026|1
Seal|s|e|45000|313|530|2023|2026|1
Dolphin|h|e|32000|95|204|2023|2026|1`,
  },
  {
    name: "MG", origin: "CN", weight: 1, tier: "budget", drive: "f", tags: { ph: "PHEV" },
    trims: ["Standard", "Comfort", "Luxury"],
    models: `MG4|h|e|35000|170|435|2022|2026|2
ZS|u|p,e|25000|106|177|2018|2026|2
HS|u|p,ph|30000|162|258|2019|2026|1`,
  },
];

for (const make of MAKES) {
  make.models = make.models.split("\n").map((line) => {
    const [name, bodies, fuels, price, hpMin, hpMax, from, to, weight] = line.trim().split("|");
    return {
      name,
      bodies: bodies.split(","),
      fuels: fuels.split(","),
      basePrice: Number(price),
      hpMin: Number(hpMin),
      hpMax: Number(hpMax),
      yearFrom: Number(from),
      yearTo: Number(to),
      weight: Number(weight),
    };
  });
}

// Countries with a market-share weight and cities weighted by population (millions).
export const COUNTRIES = [
  { code: "DE", weight: 35, cities: [["Berlin", 3.7], ["Hamburg", 1.9], ["Munich", 1.5], ["Cologne", 1.1], ["Frankfurt", 0.77], ["Stuttgart", 0.63], ["Düsseldorf", 0.62], ["Leipzig", 0.6], ["Dortmund", 0.59], ["Essen", 0.58], ["Bremen", 0.57], ["Dresden", 0.56], ["Hanover", 0.54], ["Nuremberg", 0.52]] },
  { code: "IT", weight: 20, cities: [["Rome", 2.8], ["Milan", 1.4], ["Naples", 0.92], ["Turin", 0.85], ["Palermo", 0.63], ["Genoa", 0.56], ["Bologna", 0.39], ["Florence", 0.36], ["Bari", 0.32], ["Verona", 0.26]] },
  { code: "FR", weight: 12, cities: [["Paris", 2.1], ["Marseille", 0.87], ["Lyon", 0.52], ["Toulouse", 0.49], ["Nice", 0.34], ["Nantes", 0.32], ["Montpellier", 0.3], ["Strasbourg", 0.29], ["Bordeaux", 0.26], ["Lille", 0.23]] },
  { code: "NL", weight: 8, cities: [["Amsterdam", 0.9], ["Rotterdam", 0.65], ["The Hague", 0.55], ["Utrecht", 0.36], ["Eindhoven", 0.24], ["Groningen", 0.23]] },
  { code: "BE", weight: 7, cities: [["Brussels", 1.2], ["Antwerp", 0.53], ["Ghent", 0.26], ["Charleroi", 0.2], ["Liège", 0.2], ["Bruges", 0.12]] },
  { code: "AT", weight: 6, cities: [["Vienna", 1.9], ["Graz", 0.29], ["Linz", 0.21], ["Salzburg", 0.15], ["Innsbruck", 0.13]] },
  { code: "ES", weight: 8, cities: [["Madrid", 3.3], ["Barcelona", 1.6], ["Valencia", 0.8], ["Seville", 0.69], ["Zaragoza", 0.67], ["Málaga", 0.58], ["Bilbao", 0.35]] },
];

// Fictional dealer names built from common surnames.
export const DEALER_PATTERNS = {
  DE: { surnames: ["Müller", "Schmidt", "Schneider", "Fischer", "Weber", "Meyer", "Wagner", "Becker", "Hoffmann", "Schulz", "Koch", "Richter"], patterns: ["Autohaus {s}", "{s} Automobile GmbH", "Auto {s}", "{c} Car Center", "Autozentrum {s}"] },
  IT: { surnames: ["Rossi", "Russo", "Ferrari", "Esposito", "Bianchi", "Romano", "Colombo", "Ricci", "Marino", "Greco"], patterns: ["{s} Automobili", "Autosalone {s}", "{s} Auto S.r.l.", "Car Point {c}"] },
  FR: { surnames: ["Martin", "Bernard", "Dubois", "Thomas", "Robert", "Richard", "Petit", "Durand", "Leroy", "Moreau"], patterns: ["Garage {s}", "{s} Automobiles", "Auto {c}", "Espace Auto {s}"] },
  NL: { surnames: ["de Jong", "Jansen", "de Vries", "van den Berg", "Bakker", "Visser", "Smit", "Meijer"], patterns: ["{s} Auto's", "Autobedrijf {s}", "Autohandel {c}"] },
  BE: { surnames: ["Peeters", "Janssens", "Maes", "Jacobs", "Mertens", "Willems", "Claes", "Dubois"], patterns: ["Garage {s}", "{s} Cars", "Auto {c}"] },
  AT: { surnames: ["Gruber", "Huber", "Bauer", "Wagner", "Pichler", "Steiner", "Moser", "Mayer"], patterns: ["Autohaus {s}", "{s} KFZ", "Auto {s} GmbH"] },
  ES: { surnames: ["García", "Fernández", "González", "Rodríguez", "López", "Martínez", "Sánchez", "Pérez"], patterns: ["Automóviles {s}", "{s} Motor", "Autos {c}"] },
};

// key, base probability, extra per model year after 2015, per-tier boost, applicability
export const FEATURES = [
  ["bluetooth", 0.75, 0.03, 0.05],
  ["climate_control", 0.6, 0.02, 0.2],
  ["cruise_control", 0.55, 0.02, 0.15],
  ["alloy_wheels", 0.6, 0.01, 0.25],
  ["parking_sensors", 0.45, 0.04, 0.2],
  ["navigation", 0.4, 0.03, 0.3],
  ["apple_carplay", 0.25, 0.08, 0.1, (c) => c.year >= 2016],
  ["android_auto", 0.22, 0.08, 0.1, (c) => c.year >= 2016],
  ["parking_camera", 0.2, 0.06, 0.25],
  ["led_headlights", 0.2, 0.07, 0.3],
  ["heated_seats", 0.3, 0.03, 0.3],
  ["isofix", 0.7, 0.02, 0.05, (c) => c.seats > 2],
  ["keyless_entry", 0.15, 0.05, 0.3],
  ["lane_assist", 0.1, 0.07, 0.2],
  ["blind_spot", 0.08, 0.05, 0.25],
  ["adaptive_cruise", 0.06, 0.06, 0.3],
  ["leather_steering_wheel", 0.35, 0.02, 0.35],
  ["electric_tailgate", 0.05, 0.03, 0.3, (c) => ["estate", "suv", "hatchback"].includes(c.body_type)],
  ["panoramic_roof", 0.06, 0.02, 0.2, (c) => !["convertible", "van", "pickup"].includes(c.body_type)],
  ["head_up_display", 0.02, 0.03, 0.25],
  ["camera_360", 0.02, 0.03, 0.25],
  ["ventilated_seats", 0.01, 0.01, 0.2],
  ["premium_sound", 0.05, 0.01, 0.3],
  ["tow_bar", 0.12, 0, 0.05, (c) => ["estate", "suv", "van", "pickup"].includes(c.body_type)],
  ["heat_pump", 0.35, 0.05, 0.1, (c) => c.fuel === "electric"],
];

export const TIER_LEVEL = { budget: 0, mainstream: 0.25, premium: 0.7, luxury: 1, sports: 0.9 };

export const COLORS = [
  ["grey", 22], ["black", 20], ["white", 18], ["silver", 12], ["blue", 10], ["red", 7],
  ["brown", 3], ["green", 3], ["beige", 2], ["yellow", 1], ["orange", 1], ["purple", 0.5], ["gold", 0.5],
];
