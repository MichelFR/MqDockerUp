FROM node:26-alpine

# Install 'tini'. No compiler toolchain is needed: SQLite comes from Node's
# built-in node:sqlite, and the only remaining native addon (cpu-features, an
# optional dependency of ssh2) is skipped when it cannot be built.
RUN apk add --no-cache tini

# Create and set the working directory
WORKDIR /app

# Copy package files
COPY package*.json ./

# Install dependencies
RUN npm ci

# Copy the rest of the application
COPY . .

# Compile TypeScript to dist/
RUN npm run build

# Specify the command to run
CMD ["npm", "run", "start"]
