const path = require('path');
const HtmlWebpackPlugin = require('html-webpack-plugin');
const CopyPlugin = require('copy-webpack-plugin');

module.exports = {
	mode: 'development',
	entry: {
		index: './src/index.js',
	},
	devServer: {
		static: {
			directory: path.join(__dirname, 'dist'),
		},
		host: '0.0.0.0',
		server: 'https',
		compress: true,
		port: 8081,
		client: {
			overlay: {
				warnings: false,
				errors: true,
				// Suppress the WebXR "XRFrame access outside the callback"
				// InvalidStateError that Three.js can throw transiently while
				// a session is ending — it's recovered automatically by our
				// init.js sessionend handler and is not actionable for users.
				runtimeErrors: (error) => {
					const message = String(error?.message || error || '');
					if (
						message.includes('XRFrame access outside') ||
						message.includes('detectedPlanes') ||
						message.includes('XRFrame')
					) {
						return false;
					}
					return true;
				},
			},
		},
	},
	output: {
		filename: '[name].bundle.js',
		path: path.resolve(__dirname, 'dist'),
		clean: true,
	},
	plugins: [
		new HtmlWebpackPlugin({
			template: './src/index.html',
		}),
		new CopyPlugin({
			patterns: [
				{ from: 'src/assets', to: 'assets', noErrorOnMissing: true },
			],
		}),
	],
	devtool: 'source-map',
};
