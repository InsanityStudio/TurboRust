const path = require('path');
const {DefinePlugin} = require('webpack');
const CopyWebpackPlugin = require('copy-webpack-plugin');

const normalizePath = (p) => {
    const resolved = path.resolve(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};

const MODULE_OVERRIDES = new Map([
    ['node_modules/scratch-gui/src/lib/brand.js', 'src-renderer-webpack/overrides/brand.js'],
    ['node_modules/scratch-gui/src/lib/themes/accent/red.js', 'src-renderer-webpack/overrides/accent-red.js'],
    ['node_modules/scratch-gui/src/lib/themes/accent/rainbow.js', 'src-renderer-webpack/overrides/accent-rainbow.js'],
    ['node_modules/scratch-gui/src/components/menu-bar/tw-theme-accent.jsx', 'src-renderer-webpack/overrides/tw-theme-accent.jsx'],
    ['node_modules/scratch-gui/src/components/menu-bar/menu-bar.jsx', 'src-renderer-webpack/overrides/menu-bar.jsx'],
    ['node_modules/scratch-gui/src/components/loader/loader.jsx', 'src-renderer-webpack/overrides/loader.jsx'],
    ['node_modules/scratch-gui/src/components/tw-settings-modal/settings-modal.jsx', 'src-renderer-webpack/overrides/settings-modal.jsx'],
    ['node_modules/scratch-gui/src/components/tw-invalid-embed/invalid-embed.css', 'src-renderer-webpack/overrides/invalid-embed.css'],
    ['node_modules/scratch-gui/src/lib/libraries/extensions/gallery/gallery.svg', 'src-renderer-webpack/overrides/gallery.svg'],
    ['node_modules/scratch-gui/src/lib/libraries/extensions/tw/tw.svg', 'src-renderer-webpack/overrides/tw.svg'],
    ['node_modules/scratch-gui/src/addons/addons/drag-drop/userscript.js', 'src-renderer-webpack/overrides/drag-drop-userscript.js'],
    ['node_modules/scratch-gui/src/lib/sb-file-uploader-hoc.jsx', 'src-renderer-webpack/overrides/sb-file-uploader-hoc.jsx'],
    ['node_modules/scratch-gui/src/lib/vm-listener-hoc.jsx', 'src-renderer-webpack/overrides/vm-listener-hoc.jsx'],
    ['node_modules/scratch-gui/src/containers/sb3-downloader.jsx', 'src-renderer-webpack/overrides/sb3-downloader.jsx'],
    ['node_modules/scratch-gui/src/containers/blocks.jsx', 'src-renderer-webpack/overrides/blocks.jsx'],
    ['node_modules/scratch-gui/src/components/gui/gui.jsx', 'src-renderer-webpack/overrides/gui.jsx'],
    ['node_modules/scratch-gui/src/components/sprite-selector/sprite-selector.css', 'src-renderer-webpack/overrides/sprite-selector.css'],
    ['node_modules/scratch-gui/src/containers/costume-tab.jsx', 'src-renderer-webpack/overrides/costume-tab.jsx'],
    ['node_modules/scratch-gui/src/containers/paint-editor-wrapper.jsx', 'src-renderer-webpack/overrides/paint-editor-wrapper.jsx'],
    ['node_modules/scratch-gui/src/containers/sprite-selector-item.jsx', 'src-renderer-webpack/overrides/sprite-selector-item-container.jsx'],
    ['node_modules/scratch-gui/src/components/sprite-selector-item/sprite-selector-item.jsx', 'src-renderer-webpack/overrides/sprite-selector-item-component.jsx'],
    ['node_modules/scratch-gui/src/components/sprite-selector-item/sprite-selector-item.css', 'src-renderer-webpack/overrides/sprite-selector-item.css'],
    ['node_modules/scratch-gui/src/components/asset-panel/selector.jsx', 'src-renderer-webpack/overrides/selector.jsx'],
    ['node_modules/scratch-gui/src/lib/sortable-hoc.jsx', 'src-renderer-webpack/overrides/sortable-hoc.jsx'],
    ['node_modules/scratch-gui/src/lib/get-costume-url.js', 'src-renderer-webpack/overrides/get-costume-url.js'],
    ['node_modules/scratch-paint/src/containers/paper-canvas.jsx', 'src-renderer-webpack/overrides/paper-canvas.jsx'],
    ['node_modules/scratch-vm/src/engine/tw-platform.js', 'src-renderer-webpack/overrides/tw-platform.js'],
    ['node_modules/scratch-vm/src/extensions/tw/index.js', 'src-renderer-webpack/overrides/tw-extension.js'],
    ['node_modules/scratch-vm/src/serialization/deserialize-assets.js', 'src-renderer-webpack/overrides/deserialize-assets.js'],
    ['node_modules/scratch-vm/src/import/load-costume.js', 'src-renderer-webpack/overrides/load-costume.js'],
    ['node_modules/scratch-vm/src/import/load-sound.js', 'src-renderer-webpack/overrides/load-sound.js'],
    ['node_modules/scratch-vm/src/engine/variable.js', 'src-renderer-webpack/overrides/variable.js'],
    ['node_modules/scratch-vm/src/blocks/scratch3_data.js', 'src-renderer-webpack/overrides/scratch3_data.js'],
    ['node_modules/scratch-vm/src/compiler/irgen.js', 'src-renderer-webpack/overrides/irgen.js'],
    ['node_modules/scratch-vm/src/compiler/jsexecute.js', 'src-renderer-webpack/overrides/jsexecute.js'],
    ['node_modules/scratch-vm/src/compiler/jsgen.js', 'src-renderer-webpack/overrides/jsgen.js'],
    ['node_modules/scratch-render/src/BitmapSkin.js', 'src-renderer-webpack/overrides/bitmap-skin.js'],
    ['node_modules/scratch-render/src/SVGSkin.js', 'src-renderer-webpack/overrides/svg-skin.js'],
    ['node_modules/scratch-render/src/PenSkin.js', 'src-renderer-webpack/overrides/pen-skin.js'],
    ['node_modules/scratch-render/src/RenderWebGL.js', 'src-renderer-webpack/overrides/render-webgl.js'],
].map(([from, to]) => [
    normalizePath(path.resolve(__dirname, from)),
    path.resolve(__dirname, to)
]));

class OverrideModulesPlugin {
    apply(compiler) {
        compiler.hooks.normalModuleFactory.tap('OverrideModulesPlugin', nmf => {
            nmf.hooks.afterResolve.tap('OverrideModulesPlugin', result => {
                if (!result || !result.resource) return;
                const key = normalizePath(result.resource);
                const replacement = MODULE_OVERRIDES.get(key);
                if (replacement) {
                    result.resource = replacement;
                    result.userRequest = replacement;
                }
            });
        });
    }
}

const base = {
    mode: process.env.NODE_ENV === 'production' ? 'production' : 'development',
    devtool: process.env.NODE_ENV === 'production' ? false : 'cheap-source-map',
    target: 'web',
    module: {
        rules: [
            {
                test: /\.jsx?$/,
                loader: 'babel-loader',
                options: {
                    presets: ['@babel/preset-env', '@babel/preset-react']
                }
            },
            {
                test: /\.(svg|png|wav|gif|jpg|mp3|woff2|hex)$/,
                loader: 'file-loader',
                options: {
                    outputPath: 'static/assets/',
                    esModule: false
                }
            },
            {
                test: /\.wasm$/,
                type: 'javascript/auto',
                loader: 'file-loader',
                options: {
                    outputPath: 'static/assets/',
                    esModule: false
                }
            },
            {
                test: /\.css$/,
                use: [
                    {
                        loader: 'style-loader'
                    },
                    {
                        loader: 'css-loader',
                        options: {
                            modules: true,
                            importLoaders: 1,
                            localIdentName: '[name]_[local]_[hash:base64:5]',
                            camelCase: true
                        }
                    },
                    {
                        loader: 'postcss-loader',
                        options: {
                            postcssOptions: {
                                plugins: [
                                    'postcss-import',
                                    'postcss-simple-vars',
                                    'autoprefixer'
                                ]
                            }
                        }
                    }
                ]
            }
        ]
    }
}

module.exports = [
    {
        ...base,
        output: {
            path: path.resolve(__dirname, 'dist-renderer-webpack/editor/gui'),
            filename: 'index.js'
        },
        entry: './src-renderer-webpack/editor/gui/index.jsx',
        plugins: [
            new OverrideModulesPlugin(),
            new DefinePlugin({
                'process.env.ROOT': '""'
            }),
            new CopyWebpackPlugin({
                patterns: [
                    {
                        from: 'node_modules/scratch-blocks/media',
                        to: 'static/blocks-media/default'
                    },
                    {
                        from: 'node_modules/scratch-blocks/media',
                        to: 'static/blocks-media/high-contrast'
                    },
                    {
                        from: 'node_modules/scratch-gui/src/lib/themes/blocks/high-contrast-media/blocks-media',
                        to: 'static/blocks-media/high-contrast',
                        force: true
                    },
                    {
                        context: 'src-renderer-webpack/editor/gui/',
                        from: '*.html'
                    }
                ]
            })
        ],
        resolve: {
            alias: {
                'scratch-gui$': path.resolve(__dirname, 'node_modules/scratch-gui/src/index.js'),
                'scratch-render-fonts$': path.resolve(__dirname, 'node_modules/scratch-gui/src/lib/tw-scratch-render-fonts'),
            }
        }
    },

    {
        ...base,
        output: {
            path: path.resolve(__dirname, 'dist-renderer-webpack/editor/addons'),
            filename: 'index.js'
        },
        entry: './src-renderer-webpack/editor/addons/index.jsx',
        plugins: [
            new OverrideModulesPlugin(),
            new CopyWebpackPlugin({
                patterns: [
                    {
                        context: 'src-renderer-webpack/editor/addons/',
                        from: '*.html'
                    }
                ]
            })
        ]
    }
];
