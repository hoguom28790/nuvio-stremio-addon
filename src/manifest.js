const reference = require('../Reference.json');
const vsmov = require('./scrapers/vsmov');
const vsphim = require('./scrapers/vsphim');

// Filter out tv/sports catalogs and removed sources
const filteredCatalogs = reference.catalogs.filter(c => 
    c.type !== 'tv' && 
    c.id !== 'streamfree-live' && 
    c.id !== 'sports-live' && 
    !/^(hh3d|yan|stp|clbpx)-/.test(c.id)
).map(c => {
    if (c.id.startsWith('vsmov-')) {
        // VSMOV filters come from the scraper (only lists/genres/countries the API really serves)
        return Object.assign({}, c, {
            extra: c.extra.map(e => e.name === 'genre' ? Object.assign({}, e, { options: vsmov.CATALOG_OPTIONS }) : e)
        });
    }
    return c;
}).sort((a, b) => (a.id.startsWith('kkphim') ? 0 : 1) - (b.id.startsWith('kkphim') ? 0 : 1)); // KKPhim stays first

const hentaizGenres = [
    "Tất Cả",
    "Không Che (Uncensored)",
    "3D",
    "Ahegao",
    "Anal",
    "Bao cao su",
    "Bạo dâm",
    "Big Boobs",
    "Big girls",
    "Bondage",
    "Bú liếm",
    "Cosplay",
    "Da ngăm",
    "Đẻ con",
    "Đồ Bơi",
    "Double Penetration",
    "Đụ Vú",
    "Elf",
    "Fantasy",
    "Femdom",
    "Foot Job",
    "Furry",
    "Futanari",
    "Gái quậy",
    "Gang Bang",
    "Giáo viên",
    "Goblin",
    "Guro",
    "Harem",
    "Hiếp dâm",
    "Idol",
    "Josei",
    "Kemonomimi",
    "Loạn luân",
    "Loli",
    "Maid",
    "Mang thai",
    "Megane",
    "MILF",
    "Mind Break",
    "Monster",
    "Ngủ",
    "NTR",
    "Nữ sinh",
    "Plot",
    "Quấy rối",
    "Scat",
    "Sex Toy",
    "Shota",
    "Softcore",
    "Stocking",
    "Sữa mẹ",
    "Succubus",
    "Thác loạn",
    "Thôi miên",
    "Threesome",
    "Thủ Dâm",
    "Thuốc kích dục",
    "Thụ thai",
    "Tiểu tiện",
    "Tống tình",
    "Trap",
    "Tsundere",
    "Ugly Bastard",
    "Vanilla",
    "Virgin",
    "Vú lép",
    "Wafuku",
    "X-Ray",
    "Xúc tu",
    "Yaoi",
    "Y Tá",
    "Yuri"
];

const hentaizCatalogs = [
    {
        type: "series",
        id: "hentaiz-anime",
        name: "HentaiZ",
        extra: [
            { name: "search", isRequired: false },
            { name: "skip", isRequired: false },
            { name: "genre", isRequired: false, options: hentaizGenres }
        ]
    },
    {
        type: "movie",
        id: "hentaiz-movie",
        name: "HentaiZ Phim",
        extra: [
            { name: "search", isRequired: false },
            { name: "skip", isRequired: false },
            { name: "genre", isRequired: false, options: hentaizGenres }
        ]
    }
];

const javhdGenres = [
    "Tất Cả",
    "Mới Cập Nhật",
    "Thịnh Hành",
    "Vietsub",
    "Có Che (Censored)",
    "Không Che (Uncensored)",
    "Người Đẹp (Beauty)",
    "Tokyo Hot",
    "S-Cute",
    "Loạn Luân",
    "Gái Xinh",
    "Vụng Trộm",
    "Gái Dâm",
    "Tập Thể",
    "Học Đường",
    "Văn Phòng",
    "Bố Chồng Nàng Dâu",
    "Hiếp Dâm",
    "Sex Teen"
];

const javhdCatalogs = [
    {
        type: "movie",
        id: "javhd-latest",
        name: "JavHD",
        extra: [
            { name: "search", isRequired: false },
            { name: "skip", isRequired: false },
            { name: "genre", isRequired: false, options: javhdGenres }
        ]
    }
];

const vlxxGenres = [
    "Tất Cả",
    "Mới Cập Nhật",
    "Vietsub",
    "Không Che",
    "Phim Hay",
    "JAV",
    "Sex Học Sinh",
    "Vụng Trộm - Ngoại Tình",
    "Phim Cấp 3",
    "Sex Mỹ - Châu Âu",
    "XVIDEOS",
    "XNXX",
    "XXX"
];

const vlxxCatalogs = [
    {
        type: "movie",
        id: "vlxx-movie",
        name: "VLXX",
        extra: [
            { name: "search", isRequired: false },
            { name: "skip", isRequired: false },
            { name: "genre", isRequired: false, options: vlxxGenres }
        ]
    }
];

const avdbGenres = [
    "Tất Cả",
    "Có Che (Censored)",
    "Không Che (Uncensored)",
    "Rò Rỉ (Uncensored Leaked)",
    "Nghiệp Dư (Amateur)",
    "Trung Quốc (Chinese AV)",
    "Hentai",
    "Phụ Đề Tiếng Anh (English Sub)"
];

const avdbCatalogs = [
    {
        type: "movie",
        id: "avdb-movie",
        name: "AVDB",
        extra: [
            { name: "search", isRequired: false },
            { name: "skip", isRequired: false },
            { name: "genre", isRequired: false, options: avdbGenres }
        ]
    }
];

const fs1Genres = [
    "Mới Cập Nhật",
    "Xem Nhiều (Hot)",
    "Mới Ra Mắt",
    "Phụ Đề Trung",
    "Kịch Bản Nhập Vai",
    "Đồng Phục",
    "Quần Tất",
    "Vào Việc Ngay",
    "Nhóm (Group)",
    "BDSM",
    "POV",
    "Quay Lén"
];

const fs1Catalogs = [
    {
        type: "movie",
        id: "fs1-movie",
        name: "Jable (fs1)",
        extra: [
            { name: "search", isRequired: false },
            { name: "skip", isRequired: false },
            { name: "genre", isRequired: false, options: fs1Genres }
        ]
    }
];

const javtifulGenres = [
    "Mới Nhất",
    "Hot Hôm Nay",
    "Hot Tuần Này",
    "Hot Tháng Này",
    "Xem Nhiều Nhất",
    "Nhiều Like Nhất",
    "Mới Thêm Hôm Nay",
    "Mới Thêm Tuần Này",
    "Mới Thêm Tháng Này"
];

const javtifulCatalogs = [
    {
        type: "movie",
        id: "javtiful-movie",
        name: "Javtiful",
        extra: [
            { name: "search", isRequired: false },
            { name: "skip", isRequired: false },
            { name: "genre", isRequired: false, options: javtifulGenres }
        ]
    }
];

const hohojGenres = [
    "Mới Nhất",
    "Loạn Luân",
    "Cưỡng Hiếp / Lăng Nhục",
    "Nội Xạ",
    "Nhóm / Đa Người",
    "Ngực Bự",
    "Ngoại Tình",
    "Nhập Vai / Kịch Bản",
    "Tất Lụa / Chân Đẹp",
    "Phun Nước",
    "Hậu Môn",
    "Đồng Phục",
    "Điều Giáo (BDSM)",
    "👤 波多野結衣",
    "👤 三上悠亞",
    "👤 北野未奈",
    "👤 凪光",
    "👤 森澤佳奈",
    "👤 河北彩花",
    "👤 楪可憐",
    "👤 橘瑪麗",
    "👤 瀬戸環奈",
    "👤 楓可憐",
    "👤 素人 (Nghiệp dư)"
];

const hohojCatalogs = [
    {
        type: "movie",
        id: "hohoj-movie",
        name: "HoHoJ",
        extra: [
            { name: "skip", isRequired: false },
            { name: "genre", isRequired: false, options: hohojGenres }
        ]
    }
];

const sexmupGenres = [
    "Mới Nhất",
    "Hiếp Dâm",
    "Loạn Luân",
    "Không Che",
    "Nhật Bản",
    "Châu Âu",
    "JAV HD",
    "XNXX",
    "Phim Hay",
    "Trung Quốc",
    "Lầu Xanh",
    "XXX",
    "VLXX",
    "Địt Nhau",
    "Học Sinh",
    "Vụng Trộm"
];

const sexmupCatalogs = [
    {
        type: "movie",
        id: "sexmup-movie",
        name: "Sex Mụp Xinh",
        extra: [
            { name: "search", isRequired: false },
            { name: "skip", isRequired: false },
            { name: "genre", isRequired: false, options: sexmupGenres }
        ]
    }
];

const javhayGenres = [
    "Mới Nhất",
    "Phim Sex JAV",
    "Loạn Luân",
    "Hiếp Dâm",
    "Trung Quốc",
    "Âu Mỹ",
    "Uncen (Không Che)",
    "Vietsub",
    "Sex Hay",
    "Sex HD",
    "Vụng Trộm",
    "Phim Sex Việt",
    "👤 Shen Nana",
    "👤 Yua Mikami",
    "👤 Tsumugi Akari",
    "👤 Airi Kijima",
    "👤 Karen Yuzuriha",
    "👤 Riho Fujimori",
    "👤 Eimi Fukada",
    "👤 Mina Kitano",
    "👤 Jun Suehiro",
    "👤 Yu Shinoda",
    "👤 Moe Amatsuka",
    "👤 Jessica Kizaki",
    "👤 Yui Hatano",
    "👤 Megu Fujiura",
    "👤 Tsubaki Sannomiya",
    "👤 Ranran Fujii",
    "👤 Li Nana"
];

const javhayCatalogs = [
    {
        type: "movie",
        id: "javhay-movie",
        name: "JavHay",
        extra: [
            { name: "search", isRequired: false },
            { name: "skip", isRequired: false },
            { name: "genre", isRequired: false, options: javhayGenres }
        ]
    }
];

const vlxxaiGenres = [
    "Mới Cập Nhật",
    "Đã Hoàn Thành",
    "Đang Cập Nhật",
    "Trùng Sinh",
    "Học Đường",
    "Loạn Luân",
    "Xuyên Không",
    "Hiện Đại",
    "Công Sở",
    "Cổ Trang",
    "Hệ Thống",
    "Tu Tiên",
    "Ngoại Tình",
    "Hấp Dẫn"
];

const vlxxaiCatalogs = [
    {
        type: "series",
        id: "vlxxai-series",
        name: "VLXX AI",
        extra: [
            { name: "search", isRequired: false },
            { name: "skip", isRequired: false },
            { name: "genre", isRequired: false, options: vlxxaiGenres }
        ]
    }
];

const heoavGenres = [
    "Phim Mới",
    "Xem Nhiều",
    "Thích Nhiều",
    "Điểm Cao",
    "Hay Nhất Tuần",
    "Không Che",
    "Jav Việt Sub",
    "Jav Không Che Việt Sub",
    "Loạn Luân",
    "Ngoại Tình",
    "Vú To",
    "Mông To",
    "Tập Thể",
    "Gái Xinh",
    "Milf",
    "Bố Chồng Nàng Dâu"
];

const heoavCatalogs = [
    {
        type: "movie",
        id: "heoav-movie",
        name: "HeoAV",
        extra: [
            { name: "search", isRequired: false },
            { name: "skip", isRequired: false },
            { name: "genre", isRequired: false, options: heoavGenres }
        ]
    }
];

const vsphimCatalogs = [
    {
        type: "movie",
        id: "vsphim-movie",
        name: "VSPhim",
        extra: [
            { name: "search", isRequired: false },
            { name: "skip", isRequired: false },
            { name: "genre", isRequired: false, options: vsphim.CATALOG_OPTIONS }
        ]
    }
];

const adultCatalogs = [...hentaizCatalogs, ...javhdCatalogs, ...vlxxCatalogs, ...avdbCatalogs, ...fs1Catalogs, ...javtifulCatalogs, ...hohojCatalogs, ...sexmupCatalogs, ...javhayCatalogs, ...vlxxaiCatalogs, ...heoavCatalogs, ...vsphimCatalogs];
const allCatalogs = [...filteredCatalogs, ...adultCatalogs];
const allPrefixes = ["tt", "kkphim:", "vsmov:", "hentaiz:", "javhd:", "vlxx:", "avdb:", "fs1:", "javtiful:", "hohoj:", "sexmup:", "javhay:", "vlxxai:", "heoav:", "vsphim:"];

const baseManifest = {
    id: "org.hophim.stremio",
    version: "1.4.11",
    name: "Hồ Phim",
    description: "Tổng hợp phim Vietsub & Thuyết minh lồng tiếng từ KKPhim, VSMOV",
    logo: "https://raw.githubusercontent.com/hoguom28790/nuvio-stremio-addon/master/logo.png",
    resources: [
        "catalog",
        {
            name: "meta",
            types: ["movie", "series"],
            idPrefixes: allPrefixes
        },
        {
            name: "stream",
            types: ["movie", "series"],
            idPrefixes: allPrefixes
        }
    ],
    types: ["movie", "series"],
    idPrefixes: allPrefixes,
    catalogs: allCatalogs,
    behaviorHints: { adult: false, p2p: false, configurable: true, configurationRequired: false }
};

function getManifest(config = {}) {
    let catalogs = allCatalogs;
    let idPrefixes = [...allPrefixes];

    if (config && Array.isArray(config.sources) && config.sources.length > 0) {
        catalogs = allCatalogs.filter(cat => {
            const prefix = cat.id.split('-')[0];
            return config.sources.includes(prefix);
        });
        idPrefixes = allPrefixes.filter(p => {
            if (p === 'tt') return true;
            const cleanP = p.replace(':', '');
            return config.sources.includes(cleanP);
        });
    }

    const resources = baseManifest.resources.map(res => {
        if (typeof res === 'object' && res.idPrefixes) {
            return Object.assign({}, res, { idPrefixes });
        }
        return res;
    });

    return Object.assign({}, baseManifest, {
        catalogs,
        idPrefixes,
        resources
    });
}

module.exports = baseManifest;
module.exports.getManifest = getManifest;



