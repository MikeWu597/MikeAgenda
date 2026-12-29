// Keep stored colors usable in CSS and in the native app. Invalid legacy
// values (including over-wide hex output from Display P3) use the same blue.
const names = new Set(`aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood
cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod
darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon
darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray
dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green
greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon
lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon
lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen
magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue
mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy
oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip
peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown
seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal
thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen transparent`.split(/\s+/));
const number = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?%?$/i;
const component = s => number.test(s) && Number.isFinite(parseFloat(s));

function agendaColor(raw) {
    const value = typeof raw === 'string' ? raw.trim() : '';
    const fallback = '#409eff';
    if (!value || value.length > 128) return fallback;
    if (/^#?(?:[a-f\d]{3,4}|[a-f\d]{6}|[a-f\d]{8})$/i.test(value)) {
        return value.startsWith('#') ? value : '#' + value;
    }
    if (names.has(value.toLowerCase())) return value;
    const fn = /^(rgb|hsl)a?\(([^()]+)\)$/i.exec(value);
    if (!fn) return fallback;
    const sections = fn[2].split('/').map(s => s.trim());
    const comma = fn[2].includes(',');
    if (sections.length > (comma ? 1 : 2)) return fallback;
    const tokens = comma ? sections[0].split(',').map(s => s.trim()) : sections[0].split(/\s+/);
    const alpha = comma && tokens.length === 4 ? tokens.pop() : sections[1];
    if (tokens.length !== 3 || (alpha !== undefined && !component(alpha))) return fallback;
    if (fn[1].toLowerCase() === 'rgb') return tokens.every(component) ? value : fallback;
    const hue = tokens[0].replace(/(?:turn|grad|rad|deg)$/i, '');
    return component(hue) && !hue.endsWith('%') && tokens.slice(1).every(t => t.endsWith('%') && component(t))
        ? value : fallback;
}

module.exports = agendaColor;
